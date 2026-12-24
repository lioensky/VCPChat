'use strict';
const { conversationKey } = require('./historyMutationQueue');
const { REQUEST_ID_PATTERN } = require('./senderTaskRegistry');

const RETIRED_LIMIT = 256;
const ROLE_END = '<<<[END_ROLE_DIVIDE_USER]>>>';

const isPlainText = chunk => {
    const choice = chunk?.choices?.[0];
    return chunk.choices?.length === 1 && !choice.index && !choice.finish_reason && !chunk.usage
        && typeof choice.delta?.content === 'string'
        && Object.keys(choice.delta).every(key => key === 'content' || key === 'role');
};

/**
 * 主窗普通单聊的应用级宿主，设计见 docs/VChat-Stream-Core-P2-Host.md。
 * 一次请求一个 op：宿主是终稿和准入收尾的唯一写者，窗口只是可替换的观察者。
 */
function createChatStreamHost({
    historyQueue, admission, publish = null, logger = console,
    commitTimeoutMs = 15000, settleTimeoutMs = 60000, compactionTimeoutMs = 600000, settleAttempts = 3,
} = {}) {
    const ops = new Map(); // messageId → op；收尾后留一份轻量回执，迟到的请求只能读到它
    let observer = null, detachObserver = null, epoch = 0;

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
            controller: new AbortController(), since: Date.now(), epoch, log: [], published: false, streaming: true,
            decision: null, interrupted: false, terminal: null, kind: null, deferred: false, saved: false, write: null,
            claimed: false, settled: null, settledOk: false, attempts: 0, timer: null, retired: false,
            get sender() { return observer; },
            finish() { op.streaming = false; },
        };
        op.ended = new Promise(resolve => { op.end = resolve; });
        ops.set(id, op);
        return op;
    }

    /** 每个事实先记入接回日志，再给观察者；publish 是订阅层的接入点，不参与提交。 */
    function emit(op, packet) {
        if (op.terminal) return;
        for (const chunk of packet.chunks ?? []) {
            const last = op.log.at(-1);
            if (last?.merged && isPlainText(chunk)) last.chunk.choices[0].delta.content += chunk.choices[0].delta.content;
            else if (isPlainText(chunk)) op.log.push({ merged: true, chunk: { choices: [{ delta: { content: chunk.choices[0].delta.content } }] } });
            else op.log.push({ chunk });
        }
        if (packet.decision) op.decision = packet.decision;
        forward(op, packet);
        deliver(op, packet);
    }

    function forward(op, packet) {
        try { publish?.(packet, { messageId: op.id, operationId: op.operationId, scope: op.scope }); }
        catch (error) { logger.warn('[ChatStreamHost] publish failed', error.message); }
    }

    /** 首个终态生效。defer：用户在任何内容送达前按了停止，窗口多半会撤回提问，等它要求保存时才写。 */
    function finish(op, packet, { defer = false, silent = false } = {}) {
        if (op.terminal) return false;
        op.terminal = packet;
        op.kind = packet.terminalMessage.finishReason;
        op.deferred = defer;
        op.end();
        forward(op, packet);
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
        })().catch(error => { op.write = null; throw error; });
        let timer;
        return Promise.race([op.write, new Promise((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('终稿保存超时，结果待核实')), commitTimeoutMs);
        })]).then(() => ({ success: true, messageId: op.id }), error => {
            logger.warn('[ChatStreamHost] commit failed', op.id, error.message);
            op.error = error.message || String(error);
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
        const report = error => admission.reportUncertain(op.scope, op.token, error);
        op.settled = (async () => {
            const saved = op.deferred || op.saved || (!op.error && (await commit(op)).success);
            if (!saved) return report(op.error);
            if (op.kind === 'failed') return report(op.terminal.error || '流式生成失败');
            // 重开的窗口不知道旧窗口的接续意图，由宿主补上。
            if (request === 'relay' ? op.decision && op.kind === 'completed' : (request === null || op.handedOver) && relayDue(op)) {
                const receipt = await admission.relay(op.scope, op.token, { saved: true });
                if (!receipt?.success) await report(receipt?.error || receipt?.code || '工具返回中继交接失败');
                return receipt;
            }
            return admission.release(op.scope, op.token, { saved: true });
        })().then(receipt => {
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

    // 未保存的正文、以及还没有窗口认领过提交后动作的运行都留着，供重开的窗口接回。
    function retire(op) {
        const unclaimed = !op.claimed && !(observer && op.epoch === epoch) && op.saved;
        if (!op.settledOk || (!op.saved && !op.deferred) || unclaimed) return;
        op.retired = true;
        op.log = [];
        op.terminal = { terminalMessage: null };
        const retired = [...ops.values()].filter(entry => entry.retired);
        for (const entry of retired.slice(0, Math.max(0, retired.length - RETIRED_LIMIT))) ops.delete(entry.id);
    }

    /** 新文档就绪（preload 每个文档只调一次）：换观察者，把仍归宿主的运行从头接回去。 */
    function attach(sender) {
        observe(sender);
        epoch++;
        for (const op of [...ops.values()]) {
            if (op.retired) continue;
            op.epoch = epoch;
            op.handedOver = true;
            if (!op.claimed && !op.deferred) {
                const head = { messageId: op.id, context: op.context, streamOperationId: op.operationId, mainLane: true };
                deliver(op, { ...head, type: 'start' });
                if (op.log.length) deliver(op, { ...head, type: 'stream-batch', chunks: op.log.map(entry => entry.chunk) });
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
        begin, emit, finish, attach, receipt,
        get(id) { const op = ops.get(id); return op?.streaming ? op : undefined; },
        snapshot: () => [...ops.values()].filter(op => op.streaming).map(op => ({
            senderId: observer?.id ?? null, requestId: op.id, messageId: op.id, agentId: op.scope.itemId,
            topicId: op.scope.topicId, operation: 'chat:stream', cancelOnNavigation: false,
            state: op.controller.signal.aborted ? 'cancelling' : 'running', ageMs: Date.now() - op.since,
        })),
    };
}

module.exports = { createChatStreamHost };
