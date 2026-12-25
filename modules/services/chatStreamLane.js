'use strict';
const { REQUEST_ID_PATTERN } = require('./senderTaskRegistry');
const { conversationKey } = require('./historyMutationQueue');
const { hasPendingHandoff } = require('./toolLoopHandoff');
const { createStreamSession } = require('../chat/streamSession.js');
const { createNativeToolCallStream } = require('../chat/nativeToolCallStream.js');
const { measureContextTokens, estimateTextTokens, estimateHistoryPrefixTokens } = require('../chat/contextCompactionService.js');
const { normalizeContextUsage } = require('../chat/streamTransientHistory.js');
const { findToolReturnBoundary } = require('../renderer/toolReturnBoundary.js');
const { TOOL_BATCH_END_PREFIX, collectToolBatchRanges } = require('../renderer/toolBatchRegions.js');
const { TOOL_RESULT_END_MARKER } = require('../renderer/toolResultRegions.js');
const { warnStreamFactsFallback } = require('../chat/streamFactsFallback.js');
const { splitLeadingReceipt } = require('../chat/hostedToolHistory.js');
const { buildTerminalPayload, updateDrafts } = require('../chat/streamTerminalPayload.js');

const MARKER_TAIL = '<<<[VCP_TOOL_BATCH_START:'.length;

// Request identity, not webContents.id, owns the controller. Document loss remains
// a fail-closed policy until an independent durable writer is available.
function createRequestLanes() {
    const live = new Map(), observers = new Map();
    function begin(sender, id, operationId, context) {
        if (!REQUEST_ID_PATTERN.test(id) || live.has(id)) throw new Error('Invalid or duplicate stream request');
        const scope = { itemType: 'agent', itemId: context.agentId, topicId: context.topicId };
        const key = conversationKey(scope);
        let observer = observers.get(sender);
        if (!observer) {
            const tasks = new Set();
            const detach = () => { for (const task of [...tasks]) task.controller.abort('observation-ended'); };
            const navigate = (_e, _url, inPlace, main) => { if (main && !inPlace) detach(); };
            sender.on('destroyed', detach);
            sender.on('render-process-gone', detach);
            sender.on('did-start-navigation', navigate);
            observer = { tasks, detach, navigate };
            observers.set(sender, observer);
        }
        const task = { sender, id, operationId, scope, key, controller: new AbortController(), since: Date.now(), finish() {
            if (live.get(id) !== task) return;
            live.delete(id);
            observer.tasks.delete(task);
            if (observer.tasks.size) return;
            observers.delete(sender);
            sender.removeListener('destroyed', observer.detach);
            sender.removeListener('render-process-gone', observer.detach);
            sender.removeListener('did-start-navigation', observer.navigate);
        } };
        live.set(id, task);
        observer.tasks.add(task);
        return task;
    }
    return { begin, get: id => live.get(id), snapshot: () => [...live.values()].map(t => ({ senderId: t.sender.id,
        requestId: t.id, messageId: t.id, agentId: t.scope.itemId, topicId: t.scope.topicId,
        operation: 'chat:stream', state: t.controller.signal.aborted ? 'cancelling' : 'running',
        cancelOnNavigation: true, ageMs: Date.now() - t.since })) };
}

/** 本条回复之外的上下文：时间戳、预算基数和用量换算所需的前缀估算。 */
function measureLane({ id, since }, { history, config, enabled }) {
    const index = history.findIndex(m => m.id === id);
    const limit = Number(config.contextTokenLimit);
    const measured = enabled && limit > 0 && Number.isFinite(limit)
        ? measureContextTokens(history.filter(m => m.id !== id), config.systemPrompt || '') : null;
    return { timestamp: history[index]?.timestamp ?? since, limit, budget: measured && measured.fixed < limit ? measured : null,
        prefix: estimateHistoryPrefixTokens(history, index < 0 ? history.length : index) };
}

/** 到了新的安全点：要压缩，或有排队消息且工具返回之后还没有新正文时，在这里打断。 */
function takeDecision({ admission, handoff, scope, needed, boundary, hasNewText }) {
    const queued = Boolean(handoff && hasPendingHandoff(admission.queuePreview(scope), scope));
    return needed || (queued && !hasNewText) ? { needsCompression: needed, hasPending: queued, boundary } : undefined;
}

/** 终态包：payload 同 buildTerminalPayload。 */
function terminalPacket({ id, scope, operationId }, { event, kind, payload, base, context }) {
    const content = payload.assistantSegments || (payload.fullResponse.trim() && !['思考中','Thinking...','thinking...'].includes(payload.fullResponse.trim()))
        ? payload.fullResponse : payload.error ? `[系统错误] ${payload.error}` : '';
    const message = { id, role: 'assistant', agentId: scope.itemId, topicId: scope.topicId, name: context.agentName,
        timestamp: base.timestamp, isThinking: false, content,
        finishReason: kind, contextUsage: normalizeContextUsage(payload.usage, base.prefix),
        ...(context.admissionToken ? { admissionToken: context.admissionToken } : {}),
        ...(payload.assistantSegments ? { assistantSegments: payload.assistantSegments } : {}) };
    return { ...event, mainLane: true, terminalMessage: message, streamOperationId: operationId };
}

/**
 * resume：从中途接手时已判断过的安全点、是否已移交、是否已要求压缩；已送出的内容随后用 absorb 恢复。
 * observe：影子比对用，得知每个安全点和终稿，不参与决定。
 */
function createDataLane(task, { send, history, config, enabled, admission, handoff, context, onDecision, facts: useFacts = false, factsShadow = false,
    base = measureLane(task, { history, config, enabled }), resume = null, observe = null }) {
    const { id, operationId, key, scope, controller } = task;
    const native = createNativeToolCallStream(), drafts = new Map();
    const { limit, budget } = base;
    const openSession = () => createStreamSession({ sessionId: operationId, conversationKey: key });
    // 统一事实接管安全点、token 和终稿，由 mainChatStreamFacts 决定（默认打开）；也可以是工厂。旧扫描只在关闭时、影子比对时或事实出错后运行。
    let facts = null, scans = !useFacts || Boolean(factsShadow);
    // 归宿主的运行由宿主订阅会话；其余运行有了统一事实，就不必再攒一份会话正文。
    let session = scans || task.hosted ? openSession() : null;
    const received = scans ? null : []; // 只为退回旧扫描时补齐状态
    // 影子比对，默认关闭；factsShadow 也可以是报告回调。
    const shadow = factsShadow ? require('./streamFactsShadow.js').createStreamFactsShadow({ operationId,
        baseTokens: budget?.total, ...(typeof factsShadow === 'function' ? { report: factsShadow } : {}) }) : null;
    const calls = [];
    let handedOff = resume?.handedOff ?? false;
    let weight = 0, pending = null, lastBoundary = resume?.boundary ?? 0, receiptEnd = 0, candidate = false, masked = false;
    let compression = resume?.compression ?? false;
    let headroom = 0, unmeasured = 0, measuredPending = compression;
    let chunks = [], bytes = 0, timer = null, closed = false, lastWrite = -Infinity;
    const overlap = Math.max(TOOL_BATCH_END_PREFIX.length, TOOL_RESULT_END_MARKER.length) - 1;
    let tail = '';
    let length = 0;
    if (useFacts) {
        try {
            facts = (typeof useFacts === 'function' ? useFacts : require('../chat/streamFacts.js').createStreamFacts)({ operationId, native, lazy: true });
        } catch (error) { scanInstead(error); }
    }
    /** 事实出错不能影响回复：用已收到的内容补齐旧扫描的状态，本条回复此后只走旧扫描。 */
    function scanInstead(error) {
        facts = null;
        warnStreamFactsFallback('Main 数据通道', error);
        if (scans) return;
        scans = true;
        const feed = session ? null : session = openSession();
        for (const value of received) { feed?.pushChunk(value); track(value); }
        received.length = 0;
        candidate = true;
    }
    const fromFacts = read => {
        if (!facts) return undefined;
        try { return read(facts); } catch (error) { scanInstead(error); return undefined; }
    };
    function push(value) {
        if (value.vcpHostedToolCalls) drafts.clear();
        session?.pushChunk(value);
        if (scans) track(value);
        else received.push(value);
    }
    /** 旧扫描所需的逐片状态。 */
    function track(value) {
        if (value.vcpHostedToolCalls) {
            calls.push(...value.vcpHostedToolCalls); pending = length;
            return;
        }
        length += value.length;
        const window = tail + value;
        if (window.includes(TOOL_BATCH_END_PREFIX) || window.includes(TOOL_RESULT_END_MARKER)
            || (masked && /[`~]/.test(value))) candidate = true;
        tail = window.slice(-overlap);
        if (budget) {
            weight += value.length;
            for (let i = 0; i < value.length; ++i) if (value.charCodeAt(i) >= 0x4e00 && value.charCodeAt(i) <= 0x9fff) weight++;
        }
    }
    /** 旧做法：结束标记出现后从头扫描全文。 */
    function scanBoundary() {
        const text = session.snapshot.text;
        const sealed = pending === null ? null : splitLeadingReceipt(text.slice(pending));
        if (sealed) {
            receiptEnd = pending + sealed.raw.indexOf(sealed.receipt) + sealed.receipt.length;
            pending = null;
        }
        // 与渲染端同一规则：安全点不早于最近一个结构化回执。
        const found = pending === null ? findToolReturnBoundary(text) : 0;
        const boundary = found >= receiptEnd ? found : 0;
        shadow?.boundary(boundary);
        // 批次未闭合时只等结束标记。批次外还可能是标记只到了一半，或被代码围栏挡住。
        masked = boundary <= lastBoundary && collectToolBatchRanges(text).at(-1)?.closed !== false;
        const lastEnd = text.lastIndexOf(TOOL_BATCH_END_PREFIX);
        candidate = boundary <= lastBoundary && (lastEnd >= 0 && !text.includes(']>>>', lastEnd)
            || masked && (pending !== null || /[<[`~]/.test(text.slice(-MARKER_TAIL))));
        return boundary;
    }
    const estimateCalls = () => {
        const allCalls = native.hasPending() ? calls.concat(native.snapshotPending()) : calls;
        return Math.ceil(weight / 3) + (allCalls.length ? estimateTextTokens(JSON.stringify(allCalls)) : 0);
    };
    /** 是否值得现在就查安全点。 */
    const ready = () => {
        if (handedOff || native.hasPending()) return false;
        const boundary = fromFacts(value => value.boundary);
        return boundary === undefined ? candidate : boundary > lastBoundary;
    };
    function flush() {
        clearTimeout(timer); timer = null;
        if (!chunks.length || closed || controller.signal.aborted) return;
        const batch = chunks; chunks = []; bytes = 0;
        let decision;
        try {
            let needed = compression;
            // 估算 token 的增量不会超过收到的字节数，没到余量就不必重新序列化整份工具参数。
            // 已超限后只有作废未完成的调用才会回落。
            if (budget && (compression ? measuredPending && !native.hasPending() : unmeasured >= headroom)) {
                measuredPending = native.hasPending();
                const live = fromFacts(value => value.tokens.live);
                const scanned = scans ? estimateCalls() : 0;
                if (scans) shadow?.tokens(budget.total + scanned);
                headroom = limit - budget.total - (live ?? scanned);
                unmeasured = 0;
                needed = headroom <= 0;
            }
            if (needed !== compression) { compression = needed; handoff?.setCompression(needed); }
            if (!handedOff && !native.hasPending() && (facts || candidate)) {
                const known = fromFacts(value => value.boundary);
                const scanned = scans && candidate ? scanBoundary() : 0;
                const boundary = known ?? scanned;
                if (boundary > lastBoundary) {
                    lastBoundary = boundary;
                    const rest = (fromFacts(value => value.textFrom(boundary)) ?? session.snapshot.text.slice(boundary)).trim();
                    const marker = '<<<[END_ROLE_DIVIDE_USER]>>>';
                    const hasNewText = !marker.startsWith(rest);
                    observe?.boundary(boundary, hasNewText);
                    decision = takeDecision({ admission, handoff, scope, needed, boundary, hasNewText });
                }
            }
        } catch (error) { console.warn('[MainLane] budget check failed', error); }
        send({ type: 'stream-batch', chunks: batch, decision, messageId: id, context, streamOperationId: operationId, mainLane: true });
        if (decision && onDecision) {
            handedOff = true;
            candidate = false;
            if (onDecision() === false) handedOff = false; // 这次没有接手，后面的安全点继续判断
        }
    }
    function close() { closed = true; clearTimeout(timer); chunks = []; controller.signal.removeEventListener('abort', close); }
    controller.signal.addEventListener('abort', close, { once: true });
    function accept(chunk) {
        const preview = Object.hasOwn(chunk ?? {}, 'vcp_fc_preview');
        const values = preview ? [] : native.push(chunk);
        if (preview) updateDrafts(drafts, chunk.vcp_fc_preview);
        for (const value of values) push(value);
        fromFacts(value => value.push(chunk, values));
        shadow?.push(chunk);
    }
    return { get session() { return session; }, close,
    /** 只恢复状态：这一片已经送出过。 */
    absorb(chunk) {
        try { accept(chunk); } catch { /* 当初也因形状异常被丢弃 */ }
    }, write(chunk, size) {
        if (closed || controller.signal.aborted) return;
        if (bytes + size > 65536) flush();
        accept(chunk);
        bytes += size; unmeasured += size; chunks.push(chunk);
        const now = performance.now();
        const fresh = now - lastWrite >= 24;
        lastWrite = now;
        if (fresh || ready() || chunks.length >= 32 || bytes >= 65536) flush();
        else timer ??= setTimeout(flush, 12);
    }, finish(event) {
        if (event.cancelled) close();
        else { flush(); close(); }
        const terminal = event.cancelled ? { kind: 'cancelled', reason: 'user-stop' }
            : { kind: event.type === 'error' ? 'failed' : 'completed', error: event.error, usage: event.usage };
        const values = native.flush();
        for (const value of values) push(value);
        const known = fromFacts(value => { value.finish(terminal, values); return value.terminalPayload(); });
        const scanned = scans ? buildTerminalPayload(terminal, session.snapshot, drafts, operationId) : null;
        const payload = known ?? scanned;
        session?.terminal(terminal.kind, terminal);
        shadow?.finish(terminal, scanned);
        observe?.terminal(terminal.kind, payload, compression);
        return terminalPacket(task, { event, kind: terminal.kind, payload, base, context });
    } };
}
module.exports = { createRequestLanes, createDataLane, measureLane, takeDecision, terminalPacket };
