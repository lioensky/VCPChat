'use strict';
const { conversationKey } = require('./historyMutationQueue');
const { REQUEST_ID_PATTERN } = require('./senderTaskRegistry');

const RETIRED_LIMIT = 256;
const ROLE_END = '<<<[END_ROLE_DIVIDE_USER]>>>';

const DESKTOP_PUSH = '<<<[DESKTOP_PUSH]>>>';

/**
 * 主窗普通单聊的应用级宿主，设计见 docs/VChat-Stream-Core-P2-Host.md。
 * 一次请求一个 op：宿主是终稿和准入收尾的唯一写者，窗口只是可替换的观察者。
 */
function createChatStreamHost({
    historyQueue, admission, subscriptions = null, logger = console,
    commitTimeoutMs = 15000, settleTimeoutMs = 60000, compactionTimeoutMs = 600000, settleAttempts = 3,
} = {}) {
    const ops = new Map(); // messageId → op；收尾后留一份轻量回执，迟到的请求只能读到它
    const watchers = new Map(); // subscriptionId → 当前文档的正文订阅
    let observer = null, detachObserver = null, epoch = 0;

    function unwatch() {
        for (const watcher of watchers.values()) watcher.unsubscribe();
        watchers.clear();
    }

    function observe(sender) {
        if (observer === sender) return;
        detachObserver?.();
        const lost = () => {
            if (observer !== sender) return;
            observer = null;
            epoch++;
            detachObserver();
            for (const op of ops.values()) if (!op.retired) advance(op);
        };
        const navigate = (_event, _url, inPlace, main) => { if (main && !inPlace) lost(); };
        sender.on('destroyed', lost);
        sender.on('render-process-gone', lost);
        sender.on('did-start-navigation', navigate);
        observer = sender;
        detachObserver = () => {
            detachObserver = null;
            unwatch();
            sender.removeListener('destroyed', lost);
            sender.removeListener('render-process-gone', lost);
            sender.removeListener('did-start-navigation', navigate);
        };
    }

    function deliver(op, packet) {
        if (!observer || observer.isDestroyed() || op.epoch !== epoch) return;
        try { observer.send('vcp-stream-event', packet); op.published = true; }
        catch (error) { logger.warn('[ChatStreamHost] delivery failed', error.message); }
    }

    function begin(sender, id, operationId, context) {
        const old = ops.get(id);
        if (!REQUEST_ID_PATTERN.test(id) || (old && !old.settledOk)) throw new Error('Invalid or duplicate stream request');
        observe(sender);
        const scope = { itemType: 'agent', itemId: context.agentId, topicId: context.topicId };
        const op = {
            hosted: true, id, operationId, context, scope, key: conversationKey(scope), token: context.admissionToken,
            controller: new AbortController(), since: Date.now(), epoch, meta: [], started: false, desktopPush: false, published: false, streaming: true,
            session: null, facts: null, decision: null, interrupted: false, terminal: null, kind: null, deferred: false, saved: false, write: null,
            claimed: false, settled: null, settledOk: false, held: false, attempts: 0, timer: null, retired: false,
            get sender() { return observer; },
            finish() { op.streaming = false; },
        };
        op.ended = new Promise(resolve => { op.end = resolve; });
        ops.set(id, op);
        return op;
    }

    // 订阅层（streamSubscriptions.js）只供观察，出错不影响提交。
    function fact(op, name, ...args) {
        try { return op.facts?.[name](...args); }
        catch (error) { logger.warn(`[ChatStreamHost] subscription ${name} failed`, error.message); return undefined; }
    }

    const status = (op, type, extra) => deliver(op, { messageId: op.id, context: op.context,
        streamOperationId: op.operationId, mainLane: true, hosted: true, type, ...extra });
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

    function subscribe(sender, id) {
        if (sender !== observer || !ops.get(id)?.facts) return null;
        const watcher = subscriptions.subscribe(id, packet => sender.send('chat-stream:packet', packet));
        if (!watcher) return null;
        watchers.set(watcher.subscriptionId, watcher);
        return watcher.snapshot;
    }

    /** 首个终态生效。defer：用户在任何内容送达前按了停止，窗口多半会撤回提问，等它要求保存时才写。 */
    function finish(op, packet, { defer = false, silent = false } = {}) {
        if (op.terminal) return false;
        op.terminal = Object.assign(packet, { hosted: true, bodyLength: op.session?.snapshot.text.length ?? 0 });
        op.kind = packet.terminalMessage.finishReason;
        op.deferred = defer;
        op.end();
        if (!silent) deliver(op, packet);
        if (defer) advance(op);
        else void commit(op).then(result => (result.success ? advance(op) : settle(op)));
        return true;
    }

    function commit(op) {
        if (op.retired && !op.saved) return Promise.resolve({ success: false, code: 'STALE_REQUEST', error: '这次生成已撤回' });
        if (op.saved) return Promise.resolve({ success: true, messageId: op.id });
        op.deferred = false;
        // 超时不代表没写：原写入未落定时，重试只等它，不发第二次。
        op.write ??= (async () => {
            await admission.validate(op.scope);
            const terminal = { ...structuredClone(op.terminal.terminalMessage), admissionTerminal: true };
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
            if (op.held) void settle(op); // 待核实期间写成了，补做收尾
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
        if (!op.terminal || op.settled || (!op.saved && !op.deferred)) return;
        clearTimeout(op.timer);
        op.timer = null;
        if (observer && op.epoch === epoch && !op.settleWhenDone) {
            const compacting = op.decision?.needsCompression && op.kind === 'completed';
            op.timer = setTimeout(() => settle(op), compacting ? compactionTimeoutMs : settleTimeoutMs);
            op.timer.unref?.();
        } else if (observer || op.kind === 'failed' || !needsWindow(op)) void settle(op);
        // 否则持有准入：下一轮要由窗口组装请求，attach 时继续。
    }

    function settle(op, request = null) {
        if (op.settled) return op.settled;
        if (!op.terminal) {
            op.settleWhenDone = true; // 窗口放弃观察不等于取消，等宿主收完再收尾
            return Promise.resolve({ success: true, pending: true });
        }
        clearTimeout(op.timer);
        op.timer = null;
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
                if (op.saved) return settle(op, request);
                retry(op);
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

    /** 终稿没存上：准入标记待核实，不释放、不清空排队。日志写不进去时租约仍在内存里，结果一样。 */
    async function hold(op) {
        op.held = true;
        try { await admission.retain(op.scope, op.token, op.error); }
        catch (error) { logger.warn('[ChatStreamHost] retain journal failed', error.message); }
        return { success: true, retained: true };
    }
    function retry(op) {
        if (op.timer || ++op.attempts >= settleAttempts) return; // 次数用完后等用户点重试或窗口重开
        op.timer = setTimeout(() => {
            op.timer = null;
            commit(op).then(result => { if (!result.success) retry(op); });
        }, settleTimeoutMs);
        op.timer.unref?.();
    }

    // 未保存的正文、以及还没有窗口认领过提交后动作的运行都留着，供重开的窗口接回。
    function retire(op) {
        const unclaimed = !op.claimed && !(observer && op.epoch === epoch) && op.saved;
        if (!op.settledOk || (!op.saved && !op.deferred) || unclaimed) return;
        op.retired = true;
        if (!op.saved) fact(op, 'close'); // 已撤回，没有可提交的历史
        op.session = op.facts = null;
        op.meta = [];
        op.terminal = { terminalMessage: null };
        const retired = [...ops.values()].filter(entry => entry.retired);
        for (const entry of retired.slice(0, Math.max(0, retired.length - RETIRED_LIMIT))) ops.delete(entry.id);
    }

    /** 新文档就绪（preload 每个文档只调一次）：换观察者，把仍归宿主的运行从头接回去。 */
    function attach(sender) {
        observe(sender);
        unwatch();
        epoch++;
        for (const op of [...ops.values()]) {
            if (op.retired) continue;
            op.epoch = epoch;
            op.handedOver = true;
            if (!op.claimed && !op.deferred) {
                announce(op);
                for (const chunk of op.meta) status(op, 'data', { chunk });
                if (op.terminal) {
                    deliver(op, op.terminal);
                    advance(op);
                }
            } else void settle(op);
        }
    }

    /**
     * 窗口沿用原有的保存、释放、中继、待核实调用；归宿主的运行由宿主执行一次并返回同一回执。
     * 返回 null 表示不归宿主，调用方走原通道。
     */
    async function receipt(sender, action, scope, subject) {
        if (sender !== observer) return null;
        const op = action === 'persist' ? ops.get(subject?.id)
            : [...ops.values()].find(entry => entry.token === subject && entry.key === conversationKey(scope));
        if (!op) return null;
        if (action !== 'persist') return settle(op, action);
        if (op.key !== conversationKey(scope) || op.token !== subject.admissionToken) {
            return { success: false, code: 'STALE_REQUEST', error: '终稿属于已被替换的生成' };
        }
        await op.ended;
        const result = await commit(op);
        if (result.success) {
            op.claimed = true;
            retire(op);
            if (!op.retired) advance(op);
        }
        return result;
    }

    return {
        begin, connect, emit, finish, attach, receipt, subscribe,
        preview: (op, value) => fact(op, 'preview', value),
        acknowledge(sender, message) { if (sender === observer) watchers.get(message?.subscriptionId)?.ack(message); },
        unsubscribe(sender, id) {
            if (sender !== observer) return;
            watchers.get(id)?.unsubscribe();
            watchers.delete(id);
        },
        get(id) { const op = ops.get(id); return op?.streaming ? op : undefined; },
        snapshot: () => [...ops.values()].filter(op => op.streaming).map(op => ({
            senderId: observer?.id ?? null, requestId: op.id, messageId: op.id, agentId: op.scope.itemId,
            topicId: op.scope.topicId, operation: 'chat:stream', cancelOnNavigation: false,
            state: op.controller.signal.aborted ? 'cancelling' : 'running', ageMs: Date.now() - op.since,
        })),
    };
}

module.exports = { createChatStreamHost };
