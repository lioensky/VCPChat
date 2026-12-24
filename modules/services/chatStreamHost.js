'use strict';
const { conversationKey } = require('./historyMutationQueue');
const { REQUEST_ID_PATTERN } = require('./senderTaskRegistry');
const { onSenderGone } = require('../ipc/senderLifetime');

const RETIRED_LIMIT = 256;
const ROLE_END = '<<<[END_ROLE_DIVIDE_USER]>>>';

const DESKTOP_PUSH = '<<<[DESKTOP_PUSH]>>>';
const STALE = Object.freeze({ success: false, code: 'STALE_REQUEST', error: '这次生成已由应用保存并收尾，或窗口已刷新' });

/**
 * 主窗普通单聊的应用级宿主，设计见 docs/VChat-Stream-Core-P2-Host.md，状态表见 P2-States.md。
 * 一次请求一个 op：宿主是终稿和准入收尾的唯一写者，窗口只是可替换的观察者。
 */
function createChatStreamHost({
    historyQueue, admission, subscriptions = null, logger = console,
    commitTimeoutMs = 15000, settleTimeoutMs = 60000, compactionTimeoutMs = 600000,
} = {}) {
    const ops = new Map(); // messageId → op；收尾后留一份轻量回执，迟到的请求只能读到它
    // 租约令牌 → op，淘汰后为 null。归过宿主的令牌不删，否则迟到的请求会被当成不归宿主而走原写入通道。
    const owners = new Map();
    const watchers = new Map(); // subscriptionId → 当前文档的正文订阅
    let observer = null, detachObserver = null, epoch = 0;
    let current; // 当前文档的标识，接回时由 preload 带来；换文档后旧文档迟到的请求凭它拒绝
    const isCurrent = (sender, document) => sender === observer && document === current;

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
            current = null;
            epoch++;
            detachObserver();
            for (const op of ops.values()) {
                if (op.retracted) op.controller.abort('user-stop'); // 窗口可能没来得及发出停止
                step(op);
            }
        };
        const release = onSenderGone(sender, lost);
        observer = sender;
        detachObserver = () => {
            detachObserver = null;
            unwatch();
            release();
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
            session: null, facts: null, decision: null, interrupted: false, terminal: null, kind: null, deferred: false, saved: false, write: null, error: null,
            questionId: null, claimed: false, retracted: false, removal: null, settling: null, settledOk: false,
            request: null, settleWhenDone: false, timer: null, retired: false,
            get sender() { return observer; },
            finish() { op.streaming = false; },
        };
        op.ended = new Promise(resolve => { op.end = resolve; });
        ops.set(id, op);
        owners.set(op.token, op);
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
        // 显式停止由停止方收尾，只告诉窗口这次运行已结束。
        if (silent) status(op, 'stream-closed');
        else deliver(op, packet);
        if (defer) step(op);
        else if (!op.retracted) void commit(op);
        return true;
    }

    function commit(op) {
        if (op.retracted) return Promise.resolve({ success: true, messageId: op.id, retracted: true });
        if (op.retired && !op.saved) return Promise.resolve(STALE);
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
        if (!op.terminal || op.settling || op.settledOk || !concluded(op)) return;
        if (op.retracted || op.settleWhenDone || !observer || op.epoch !== epoch) void settle(op);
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

    /** 终稿没存上：准入标记待核实，排队和租约都留着，隔一阵再存。 */
    function hold(op) {
        if (op.retracted) return;
        void admission.retain(op.scope, op.token, op.error)
            .catch(error => logger.warn('[ChatStreamHost] retain journal failed', error.message));
        later(op, settleTimeoutMs, commit);
    }

    // 未保存的正文、以及还没有窗口认领过提交后动作的运行都留着，供重开的窗口接回。
    function retire(op) {
        const unclaimed = !op.claimed && !op.retracted && !(observer && op.epoch === epoch) && op.saved;
        if (!op.settledOk || (!op.saved && !op.deferred && !op.retracted) || unclaimed) return;
        op.retired = true;
        if (!op.saved) fact(op, 'close'); // 已撤回，没有可提交的历史
        op.session = op.facts = null;
        op.meta = [];
        op.terminal = { terminalMessage: null };
        const retired = [...ops.values()].filter(entry => entry.retired);
        for (const entry of retired.slice(0, Math.max(0, retired.length - RETIRED_LIMIT))) {
            ops.delete(entry.id);
            owners.set(entry.token, null);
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
            if (!op || op.settledOk || !isCurrent(sender, document) || op.key !== conversationKey(scope)
                || op.id !== messages.messageId || !op.questionId || op.questionId !== messages.userMessageId) return STALE;
            op.retracted = true;
            clearTimeout(op.timer);
            removal = op.removal ??= remove(op);
        }
        let timer;
        return Promise.race([removal, new Promise(resolve => {
            timer = setTimeout(() => resolve({ success: false, error: '原写入尚未结束，结束后会继续删除' }), commitTimeoutMs);
        })]).finally(() => clearTimeout(timer));
    }
    async function remove(op) {
        if (!op.terminal) op.stop?.();
        await op.ended;
        await op.write?.catch(() => {});
        const result = await admission.removeRetracted(op.scope, op.questionId, op.id);
        op.removal = null;
        step(op);
        return result;
    }

    /** 新文档就绪（preload 每个文档只调一次）：换观察者，把仍归宿主的运行从头接回去；撤回中的不接。 */
    function attach(sender, document) {
        observe(sender);
        current = document;
        unwatch();
        epoch++;
        for (const op of [...ops.values()]) {
            if (op.retired || op.retracted) continue;
            op.epoch = epoch;
            op.handedOver = true;
            if (!op.claimed && !op.deferred) {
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
        let op = owners.get(persist ? subject?.admissionToken : subject);
        if (op === undefined && !(persist && (op = ops.get(subject?.id)))) return null;
        if (!op || !isCurrent(sender, document) || op.key !== conversationKey(scope)) return STALE;
        if (!persist) return settle(op, action);
        if (op.id !== subject.id || op.token !== subject.admissionToken) return STALE; // 已被替换的生成
        await op.ended;
        const result = await commit(op);
        if (!isCurrent(sender, document)) return STALE; // 等待期间换了文档，提交后动作归新文档
        if (result.success) {
            op.claimed = true;
            retire(op);
            step(op);
        }
        return result;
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
        begin, connect, emit, finish, attach, receipt, retract, subscribe,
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
