'use strict';
const { randomUUID } = require('node:crypto');
const { conversationKey } = require('../modules/services/historyMutationQueue');
const { createStreamSubscriptions } = require('../modules/services/streamSubscriptions');
const { onSenderGone } = require('../modules/ipc/senderLifetime');
const { createStreamSession } = require('../modules/chat/streamSession.js');
const { buildTerminalPayload } = require('../modules/chat/streamTerminalPayload.js');

const DESKTOP_PUSH = '<<<[DESKTOP_PUSH]>>>';
const REPLAY_LIMIT = 64;
const SUBSCRIPTION_PREFIX = 'group:'; // 与单聊宿主的订阅号分开，两边的包在窗口里走同一个 feed

/**
 * 群聊发言的运行事实，设计见 docs/VChat-Stream-Core-P4-Group.md。
 * groupchat.js 是唯一写者；这里只记事实、投递给窗口、供新文档接回，不写历史也不碰准入。
 */
function createGroupStreamHost({ entries = {}, getWindow, subscriptions = createStreamSubscriptions(), logger = console }) {
    const live = new Map(); // messageId → 当前代际
    const unseen = new Map(); // 窗口不在期间结束的发言，等新文档接回
    const queues = new Map(); // 会话 → JEV 运行状态事件
    const watchers = new Map();
    let observer = null, detachObserver = null, epoch = 0;

    const currentSender = () => {
        const window = getWindow();
        return window && !window.isDestroyed?.() && !window.webContents.isDestroyed() ? window.webContents : null;
    };

    function unwatch() {
        for (const watcher of watchers.values()) watcher.unsubscribe();
        watchers.clear();
    }

    function observe(sender) {
        detachObserver?.();
        observer = sender;
        epoch++;
        const release = onSenderGone(sender, () => { observer = null; detachObserver(); });
        detachObserver = () => {
            detachObserver = null;
            unwatch();
            release();
        };
    }

    function deliver(op, event) {
        if (!observer || op.epoch !== epoch || observer.isDestroyed()) return false;
        try {
            // mainLane：正文由主进程解释，终态带着权威消息。
            observer.send('vcp-stream-event', { ...event, messageId: op.id, streamOperationId: op.operationId, hosted: true, mainLane: true });
            return true;
        } catch (error) {
            logger.warn('[GroupStreamHost] delivery failed', error.message);
            return false;
        }
    }

    // 订阅层只供观察，出错不影响发言。
    function fact(op, name, ...args) {
        try { return op.facts?.[name](...args); }
        catch (error) { logger.warn(`[GroupStreamHost] subscription ${name} failed`, error.message); return undefined; }
    }

    const announce = op => deliver(op, { ...op.phase, desktopPush: op.desktopPush });

    function begin(event) {
        const { messageId: id, context } = event;
        const operationId = randomUUID();
        const session = createStreamSession({ sessionId: operationId,
            conversationKey: conversationKey({ itemType: 'group', itemId: context.groupId, topicId: context.topicId }) });
        const op = { id, operationId, context, epoch, session, facts: null, phase: event, meta: [],
            desktopPush: false, draft: null, message: null, terminal: null };
        live.set(id, op);
        unseen.delete(id);
        try { op.facts = subscriptions.open({ messageId: id, operationId, session, context }); }
        catch (error) { logger.warn('[GroupStreamHost] subscription open failed', error.message); }
        let tail = '';
        session.subscribe(value => {
            if (value.type !== 'chunk' || op.desktopPush) return;
            const text = tail + value.text;
            tail = text.slice(1 - DESKTOP_PUSH.length);
            if (!text.includes(DESKTOP_PUSH)) return;
            // 桌面推送由窗口从正文解析，话题不在屏幕上也要继续。
            op.desktopPush = true;
            if (op.phase.type === 'start') deliver(op, { type: 'stream-body', context, desktopPush: true });
        });
        return op;
    }

    function finish(op, event) {
        const { text } = op.session.snapshot;
        const failed = event.type === 'error';
        const kind = failed ? 'failed' : event.interrupted ? 'cancelled' : 'completed';
        const unsaved = !op.message && (failed || event.unsaved === true);
        let message = op.message ?? (event.unsaved ? op.draft : null);
        if (!message) {
            const payload = buildTerminalPayload({ kind, error: event.error, fullResponse: event.fullResponse },
                op.session.snapshot, new Map(), op.operationId);
            const { agentId, agentName: name, groupId, topicId } = op.context;
            message = { id: op.id, role: 'assistant', name, agentId, groupId, topicId, isGroupMessage: true,
                content: payload.fullResponse, timestamp: Date.now(),
                ...(payload.assistantSegments ? { assistantSegments: payload.assistantSegments } : {}) };
        }
        op.terminal = { ...event, context: { ...op.context, ...event.context }, terminalMessage: message,
            // 错误说明会取代正文，这时不能拿它给订阅者补尾。
            bodyLength: message.content.startsWith(text) ? text.length : 0 };
        const seen = deliver(op, op.terminal); // 先于订阅层的终态：窗口据此补齐最后一段再退订
        op.session.terminal(kind, { error: event.error });
        if (op.message) fact(op, 'commit');
        else fact(op, 'close', { unsaved, message: op.draft }); // 失败的说明也要写进历史；没有写成，就留住要写的那条或已收到的部分
        settle(op, seen);
    }

    function settle(op, seen) {
        if (live.get(op.id) !== op) return;
        live.delete(op.id);
        op.session = op.facts = null;
        if (seen) return;
        unseen.set(op.id, op);
        if (unseen.size > REPLAY_LIMIT) unseen.delete(unseen.keys().next().value);
    }

    /**
     * 一次入口调用的投递口。未启用的入口返回 null，调用方走原路径。
     * 事件只作用于本次调用开始的代际，被取代或已结束的代际不再接受任何事件。
     */
    function open(entry, sink) {
        if (entries[entry] !== true || typeof sink !== 'function') return null;
        const mine = new Map();
        let current = null;
        const active = op => Boolean(op) && !op.terminal && live.get(op.id) === op;
        function send(event) {
            const id = event?.messageId;
            let op = mine.get(id);
            if (event.type === 'remove_message') { unseen.delete(id); return sink(event); }
            if (event.type === 'agent_thinking' || (event.type === 'start' && !op)) {
                mine.set(id, op = current = begin(event));
                announce(op);
                return;
            }
            if (!op) return sink(event); // 请求发出前的失败等，没有对应的运行
            if (!active(op)) return;
            if (event.type === 'start') {
                op.phase = event;
                announce(op);
            } else if (event.type === 'data') {
                const { usage, vcp_checkpoint, vcp_input_audit, vcp_fc_preview } = event.chunk ?? {};
                if (vcp_fc_preview !== undefined) fact(op, 'preview', vcp_fc_preview);
                if (!usage && !vcp_checkpoint) return;
                const packet = { type: 'data', context: op.context, chunk: { usage, vcp_checkpoint, vcp_input_audit } };
                op.meta.push(packet);
                deliver(op, packet);
            } else if (event.type === 'end' || event.type === 'error') {
                finish(op, event);
            } else if (event.type === 'full_response') { // 非流式：整条一次给出，窗口直接替换占位
                op.terminal = event;
                const seen = deliver(op, event);
                op.session.terminal('completed');
                fact(op, op.message ? 'commit' : 'close');
                settle(op, seen);
            }
        }
        return {
            send,
            /** 解码后的一项：正文字符串，或 { vcpHostedToolCalls }。 */
            push(item) { if (active(current)) current.session.pushChunk(item); },
            /** 正要写入历史的那条。 */
            saving(message) { const op = mine.get(message?.id); if (active(op)) op.draft = message; },
            /** 终稿已写入历史，message 就是写入的那条。 */
            saved(message) { const op = mine.get(message?.id); if (active(op)) op.message = message; },
            /** 本次调用结束。还没有终态说明终稿没写成：已收完的原样给窗口并标明没存上，否则报失败，不留悬空的气泡。 */
            close() {
                for (const op of mine.values()) {
                    if (!active(op)) continue;
                    if (op.draft) finish(op, { type: 'end', context: op.context, fullResponse: op.draft.content, interrupted: op.draft.interrupted, unsaved: !op.message });
                    else finish(op, { type: 'error', context: op.context, error: '回复未能保存，结果待核实' });
                }
            },
        };
    }

    /** 队列与 JEV 事件原样发出；只记下仍在运行的会话，刷新后停止按钮才不会消失。 */
    function forward(event) {
        const key = `${event?.context?.groupId}\u0000${event?.context?.topicId}`;
        if (event?.type === 'group_queue_state' && event.reason === 'started') queues.set(key, event);
        else if (event?.type === 'group_queue_stopped' || (event?.type === 'group_queue_state' && event.reason === 'idle')) queues.delete(key);
        currentSender()?.send('vcp-stream-event', event);
    }

    /** 新文档就绪（每个文档调一次）：补发它错过的发言和仍在进行的发言，正文由它订阅时取快照。 */
    function attach(sender) {
        if (sender !== currentSender()) return false;
        observe(sender);
        for (const event of queues.values()) sender.send('vcp-stream-event', event);
        const missed = [...unseen.values()];
        unseen.clear();
        for (const op of [...missed, ...live.values()]) {
            op.epoch = epoch;
            announce(op);
            for (const packet of op.meta) deliver(op, packet);
            if (op.terminal && !deliver(op, op.terminal)) unseen.set(op.id, op);
        }
        return true;
    }

    function subscribe(sender, id) {
        if (sender !== observer || !live.has(id)) return null;
        const send = packet => sender.send('group-stream:packet', { ...packet, subscriptionId: SUBSCRIPTION_PREFIX + packet.subscriptionId });
        const watcher = subscriptions.subscribe(id, send);
        if (!watcher) return null;
        const subscriptionId = SUBSCRIPTION_PREFIX + watcher.subscriptionId;
        watchers.set(subscriptionId, watcher);
        return { ...watcher.snapshot, subscriptionId };
    }

    return Object.freeze({
        open, forward, attach, subscribe,
        acknowledge(sender, message) { if (sender === observer) watchers.get(message?.subscriptionId)?.ack(message); },
        unsubscribe(sender, id) {
            if (sender !== observer) return;
            watchers.get(id)?.unsubscribe();
            watchers.delete(id);
        },
        stats: () => ({ live: live.size, unseen: unseen.size, watchers: watchers.size }),
    });
}

module.exports = { createGroupStreamHost };
