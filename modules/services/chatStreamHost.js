'use strict';
const { conversationKey } = require('./historyMutationQueue');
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
 * 应用级宿主，设计见 docs/VChat-Stream-Core-P2-Host.md 和 docs/VChat-Stream-Core-P4-Entries.md。
 * 一次请求一个 op：宿主是终稿和准入收尾的唯一写者，窗口只是可替换的观察者。
 */
function createChatStreamHost({
    historyQueue, admission, subscriptions = null, logger = console,
    commitTimeoutMs = 15000, settleTimeoutMs = 60000, compactionTimeoutMs = 600000, settleAttempts = 3,
} = {}) {
    const ops = new Map(); // messageId → op；收尾后留一份轻量回执，迟到的请求只能读到它
    // 由宿主写入的运行：租约令牌（没有准入的用消息 ID）→ op，淘汰后为 null。
    // 归过宿主的不删，否则迟到的请求会被当成不归宿主而走原写入通道。
    const owners = new Map();
    const ownerKey = op => op.token ?? op.id;
    const withdrawn = new Set(); // 请求还没登记就撤回的令牌
    const views = new Map(); // webContents → 它当前的文档；订阅和授权都随文档失效
    let main = null; // 主窗当前文档，接手归它的运行

    function viewOf(sender) {
        const known = views.get(sender);
        if (known) return known;
        const view = { sender, live: true, watchers: new Map(), grants: new Map() };
        const lost = () => {
            view.close();
            for (const op of [...ops.values()]) {
                if (op.retired || op.view !== view) continue;
                if (op.entry.survives && !op.retract) advance(op);
                else op.controller.abort('observation-ended');
            }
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
            session: null, facts: null, decision: null, interrupted: false, terminal: null, kind: null, deferred: false, saved: false, write: null,
            claimed: false, retract: null, settled: null, settledOk: false, held: false, attempts: 0, timer: null, retired: false,
            get sender() { return op.view.live ? op.view.sender : null; },
            finish() { op.streaming = false; },
        };
        op.ended = new Promise(resolve => { op.end = resolve; });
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
        streamOperationId: op.operationId, ...(op.entry.durable ? { mainLane: true } : {}), hosted: true, type, ...extra });
    function announce(op) {
        op.started = true;
        status(op, 'start', { desktopPush: op.desktopPush });
    }

    /** lane 的 StreamSession 是唯一事实源；正文只经订阅层发给要它的窗口。 */
    function connect(op, session) {
        op.session = session;
        try { op.facts = subscriptions?.open({ messageId: op.id, operationId: op.operationId, session }); }
        catch (error) { logger.warn('[ChatStreamHost] subscription open failed', error.message); }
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
        let op;
        if (typeof target === 'string') op = ops.get(target);
        else {
            let key;
            try { key = conversationKey(target); } catch { return null; }
            op = [...ops.values()].findLast(entry => entry.key === key && !entry.saved && !entry.retired);
        }
        if (!op?.facts || !Object.values(STREAM_LEVELS).includes(level)) return null;
        const view = views.get(sender);
        const allowed = !view ? 0 : op.view === view ? STREAM_LEVELS.LIVE : view.grants.get(op.key) ?? 0;
        if (!allowed) return null;
        const watcher = subscriptions.subscribe(op.id, packet => sender.send('chat-stream:packet', packet), { level: Math.min(level, allowed) });
        if (!watcher) return null;
        view.watchers.set(watcher.subscriptionId, watcher);
        return watcher.snapshot;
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
        if (op.retract) return true;
        if (defer) advance(op);
        else void commit(op).then(result => (result.success ? advance(op) : settle(op)));
        return true;
    }

    /** 入口自己提交：终态照原样交给窗口，另附全文供它补齐尾部；宿主不写任何东西。 */
    function finishOwn(op, { mainLane, terminalMessage, ...packet }, silent) {
        const body = op.session?.snapshot.text ?? '';
        op.terminal = Object.assign(packet, { hosted: true, streamOperationId: op.operationId, body, bodyLength: body.length });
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

    function commit(op) {
        if (op.retract) return Promise.resolve({ success: true, messageId: op.id, retracted: true });
        if (op.retired && !op.saved) return Promise.resolve({ success: false, code: 'STALE_REQUEST', error: '这次生成已撤回' });
        if (op.saved) return Promise.resolve({ success: true, messageId: op.id });
        op.deferred = false;
        // 超时不代表没写：原写入未落定时，重试只等它，不发第二次。
        op.write ??= (async () => {
            if (op.entry.admitted) await admission.validate(op.scope);
            const terminal = { ...structuredClone(op.terminal.terminalMessage), ...(op.entry.admitted ? { admissionTerminal: true } : {}) };
            // 与 topic-admission:persist-assistant 相同的按 ID 合并规则。
            await historyQueue.mutate(op.scope, history => {
                const index = history.findIndex(item => item.id === op.id);
                if (index < 0) return [...history, terminal];
                if (history[index].role !== 'assistant') throw new Error('终稿 ID 与非 assistant 消息冲突');
                history[index] = { ...history[index], ...terminal };
                if (!terminal.assistantSegments) delete history[index].assistantSegments;
                return history;
            }, { requireExisting: true });
            op.saved = true;
            fact(op, 'commit');
            // 窗口已显示未保存，或正在记待核实：告诉它存上了，再走同一个推进。
            if (op.error) status(op, 'stream-saved');
            if (op.held && !op.settled) advance(op);
        })().catch(error => { op.write = null; throw error; });
        let timer;
        return Promise.race([op.write, new Promise((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('终稿保存超时，结果待核实')), commitTimeoutMs);
        })]).then(() => ({ success: true, messageId: op.id }), error => {
            logger.warn('[ChatStreamHost] commit failed', op.id, error.message);
            op.error = error.message || String(error);
            fact(op, 'control', { type: 'persist_failed', error: op.error });
            return { success: false, error: op.error, ...(error.code ? { code: error.code } : {}) };
        }).finally(() => clearTimeout(timer));
    }

    // 没有窗口参与时该怎么收尾：停在工具返回处的任务要接续，其余释放。
    function relayDue(op) {
        if (!op.decision || op.kind !== 'completed') return false;
        const rest = op.terminal.terminalMessage.content.slice(op.decision.boundary).trim();
        return op.interrupted || ROLE_END.startsWith(rest);
    }
    const needsWindow = op => relayDue(op)
        || admission.queuePreview(op.scope).some(entry => entry.state === 'queued');

    /** 已有结论（保存成功或无需保存）后推进：有窗口就限时等它完成摘要、压缩等，没有就自行收尾。 */
    function advance(op) {
        if (!op.terminal || op.settled || op.retract) return;
        if (!op.saved && !op.deferred) {
            if (!op.entry.admitted && op.held && !op.view.live) retry(op); // 原窗口没来得及处理就消失了
            return;
        }
        clearTimeout(op.timer);
        op.timer = null;
        if (op.view.live && !op.settleWhenDone && (op.entry.admitted || !op.saved)) {
            const compacting = op.decision?.needsCompression && op.kind === 'completed';
            op.timer = setTimeout(() => settle(op), compacting ? compactionTimeoutMs : settleTimeoutMs);
            op.timer.unref?.();
        } else if (!op.entry.admitted || main?.live || op.kind === 'failed' || !needsWindow(op)) void settle(op);
        // 否则持有准入：下一轮要由窗口组装请求，attach 时继续。
    }

    function settle(op, request = null) {
        if (op.settled) return op.settled;
        if (op.retract) return Promise.resolve({ success: true, pending: true });
        if (!op.terminal) {
            op.settleWhenDone = true; // 窗口放弃观察不等于取消，等宿主收完再收尾
            return Promise.resolve({ success: true, pending: true });
        }
        clearTimeout(op.timer);
        op.timer = null;
        if (!op.entry.admitted) return conclude(op);
        const report = error => admission.reportUncertain(op.scope, op.token, error);
        op.settled = (async () => {
            const saved = op.deferred || op.saved || (!op.error && (await commit(op)).success);
            if (!saved) return hold(op);
            op.held = false;
            if (op.kind === 'failed') return report(op.terminal.error || '流式生成失败');
            // 重开的窗口不知道旧窗口的接续意图，由宿主补上。
            if (request === 'relay' ? op.decision && op.kind === 'completed' : (request === null || op.handedOver) && relayDue(op)) {
                const receipt = await admission.relay(op.scope, op.token, { saved: true });
                if (!receipt?.success) await report(receipt?.error || receipt?.code || '工具返回中继交接失败');
                return receipt;
            }
            return admission.release(op.scope, op.token, { saved: true });
        })().then(receipt => {
            if (op.held) { // 没有结论：排队和租约都留着，存上之后再收尾
                op.settled = null;
                if (request) op.settleWhenDone = true; // 窗口已收尾过，存上后不再等它
                if (op.saved) advance(op);
                else retry(op);
                return receipt;
            }
            op.settledOk = true;
            retire(op);
            return receipt;
        }, error => {
            logger.error('[ChatStreamHost] settle failed', op.id, error.message);
            op.settled = null; // 自动重试有限次；之后等窗口再次请求或重开
            if (++op.attempts < settleAttempts) {
                op.timer = setTimeout(() => settle(op, request), settleTimeoutMs);
                op.timer.unref?.();
            }
            return { success: false, error: error.message || String(error) };
        });
        return op.settled;
    }

    /** 没有准入的入口：存上（或不必存）就完；没存上时，发起的窗口还在就由它决定重试，否则宿主再试。 */
    function conclude(op) {
        if (op.saved) { op.settledOk = true; retire(op); }
        else if (op.deferred || /_DELETED$/.test(op.error)) abandon(op); // 会话已被删除，不再写回
        else {
            op.held = true;
            if (op.handedOver || !op.view.live) retry(op);
        }
        return Promise.resolve({ success: true });
    }

    /** 终稿没存上：准入标记待核实，不释放、不清空排队。日志写不进去时租约仍在内存里，结果一样。 */
    async function hold(op) {
        op.held = true;
        try { await admission.retain(op.scope, op.token, op.error); }
        catch (error) { logger.warn('[ChatStreamHost] retain journal failed', error.message); }
        return { success: true, retained: true };
    }
    function retry(op) {
        if (op.timer || op.retract || ++op.attempts >= settleAttempts) return; // 次数用完后等用户点重试或窗口重开
        op.timer = setTimeout(() => {
            op.timer = null;
            commit(op).then(result => { if (!result.success) retry(op); });
        }, settleTimeoutMs);
        op.timer.unref?.();
    }

    // 未保存的正文、以及还没有窗口认领过提交后动作的运行都留着，供重开的窗口接回。
    function retire(op) {
        const unclaimed = op.entry.admitted && !op.claimed && !op.view.live && op.saved;
        if (!op.settledOk || (!op.saved && !op.deferred) || unclaimed) return;
        op.retired = true;
        if (!op.saved) { // 没有可提交的历史；只看状态的观察者要知道不会再有 committed
            if (op.entry.durable) fact(op, 'control', { type: 'withdrawn' });
            fact(op, 'close');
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
     * 用户撤回这一问一答，与停止是两件事：等在途写入落定、不再重试，删掉两条消息，最后才归还占用。
     * 返回 null 表示不归宿主；请求随后才到时由 isWithdrawn 拦下。
     */
    async function retract(sender, scope, token, { messageId, userMessageId } = {}) {
        const op = owners.get(token);
        if (op === undefined) { withdrawn.add(token); return null; }
        if (!op || !views.has(sender) || views.get(sender) !== op.view || op.id !== messageId || op.key !== conversationKey(scope)) return STALE;
        op.retract ??= (async () => {
            clearTimeout(op.timer);
            op.timer = null;
            if (!op.terminal) op.stop?.();
            await op.ended;
            await op.settled;
            await op.write?.catch(() => {});
            const result = await historyQueue.mutate(op.scope, history => history.filter(item => item.id !== op.id
                && !(item.id === userMessageId && item.role === 'user')), { requireExisting: true })
                .then(() => ({ success: true }), error => ({ success: false, error: error.message || String(error) }));
            if (!op.settledOk) {
                await admission.release(op.scope, op.token, { saved: true });
                op.settledOk = true;
            }
            op.claimed = op.deferred = true;
            retire(op);
            return result;
        })().catch(error => ({ success: false, error: error.message || String(error) }));
        let timer;
        return Promise.race([op.retract, new Promise(resolve => {
            timer = setTimeout(() => resolve({ success: false, error: '原写入尚未结束，结束后会继续删除' }), commitTimeoutMs);
        })]).finally(() => clearTimeout(timer));
    }

    /** 新文档就绪（preload 每个文档只调一次）：换观察者，把仍归宿主的运行从头接回去。 */
    function attach(sender) {
        views.get(sender)?.close();
        if (main?.live) main.close();
        main = viewOf(sender);
        for (const op of [...ops.values()]) {
            if (op.retired || !op.entry.survives) continue;
            op.view = main;
            op.handedOver = true;
            if (!op.entry.admitted) { // 不重放：重开的界面读历史，并按话题观察还没存上的那一次
                op.attempts = 0;
                if (op.held) void commit(op).then(result => { if (!result.success) conclude(op); });
            } else if (!op.claimed && !op.deferred) {
                announce(op);
                for (const chunk of op.meta) status(op, 'data', { chunk });
                op.settleWhenDone = false;
                if (op.terminal) {
                    deliver(op, op.terminal);
                    advance(op);
                }
            } else void settle(op);
        }
    }

    /**
     * 窗口沿用原有的保存、释放、中继、待核实调用；归宿主的运行由宿主执行一次并返回同一回执。
     * 返回 null 表示不归宿主，调用方走原通道；归宿主但文档已过期或回执已淘汰的明确拒绝。
     */
    async function receipt(sender, action, scope, subject) {
        const persist = action === 'persist';
        let op = owners.get(persist ? subject?.admissionToken ?? subject?.id : subject);
        if (op === undefined && persist && ops.get(subject?.id)?.entry.durable) op = ops.get(subject.id);
        if (op === undefined) return null;
        const view = views.get(sender);
        if (!op || !view || (view !== op.view && view !== main) || op.key !== conversationKey(scope)) return STALE;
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
        const result = await commit(op);
        if (!view.live) return STALE; // 等待期间换了文档，提交后动作归新文档
        if (!op.entry.admitted) {
            if (!result.success) abandon(op); // 正文在窗口里，由它重试或放弃；宿主不能过后再写回旧内容
            else void conclude(op);
        } else if (result.success) {
            op.claimed = true;
            retire(op);
            if (!op.retired) advance(op);
        }
        return result;
    }

    return {
        begin, connect, emit, finish, attach, receipt, retract, subscribe, grant,
        isWithdrawn: token => withdrawn.has(token),
        preview: (op, value) => fact(op, 'preview', value),
        acknowledge(sender, message) { views.get(sender)?.watchers.get(message?.subscriptionId)?.ack(message); },
        unsubscribe(sender, id) {
            const watchers = views.get(sender)?.watchers;
            watchers?.get(id)?.unsubscribe();
            watchers?.delete(id);
        },
        get(id) { const op = ops.get(id); return op?.streaming ? op : undefined; },
        snapshot: () => [...ops.values()].filter(op => op.streaming).map(op => ({
            senderId: op.sender?.id ?? null, requestId: op.id, messageId: op.id, agentId: op.scope.itemId,
            topicId: op.scope.topicId, operation: 'chat:stream', cancelOnNavigation: !op.entry.survives,
            state: op.controller.signal.aborted ? 'cancelling' : 'running', ageMs: Date.now() - op.since,
        })),
    };
}

module.exports = { createChatStreamHost, STREAM_ENTRIES };
