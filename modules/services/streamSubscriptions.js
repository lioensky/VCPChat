'use strict';
const { updateDrafts } = require('../chat/streamTerminalPayload.js');
const { STREAM_TERMINALS } = require('../chat/streamSession.js');

const RESERVED = new Set([...STREAM_TERMINALS, 'started', 'committed', 'hosted_tool_calls', 'hosted_tool_receipt']);
const isHighSurrogate = code => code >= 0xD800 && code <= 0xDBFF;
// 观察层级；L0 就是不订阅。低于 L3 的观察者拿不到正文位置、工具参数和终稿。
const STREAM_LEVELS = Object.freeze({ STATUS: 1, TAIL: 2, LIVE: 3 });
const redact = ({ seq, revision, event: { type, error, terminal } }) => {
    const reason = error ?? terminal?.error;
    return { seq, revision, at: 0, event: { type, ...(reason ? { error: String(reason.message || reason) } : {}) } };
};

/**
 * 运行事实 → 观察者。事实只在 StreamSession 解释一次，这里只记水位和投递。
 * 正文每个观察者一个在途包，ACK 后按最新水位再取；控制事件走独立的有序日志，至少一次投递、按 seq 去重。
 */
function createStreamSubscriptions({
    maxBytes = 256 * 1024, // 按 UTF-16 计；只约束增量，快照必须是全文
    maxLag = 1024,
    retryMs = 1000,
    maxRetryMs = 8000,
    // L2 给人扫一眼：每秒 2 次低于 WCAG 每秒 3 次的闪烁界限；120 字约两行，生成不超过 240 字/秒时相邻两次不漏字。
    tailMs = 500,
    tailLength = 120,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    reportError = (...args) => console.warn(...args),
} = {}) {
    const topics = new Map(); // messageId → { stream, observers }；观察者可跨代际存活
    let generations = 0, subscriptions = 0;

    const topicOf = messageId => {
        let topic = topics.get(messageId);
        if (!topic) topics.set(messageId, topic = { stream: null, observers: new Set() });
        return topic;
    };
    const prune = (messageId, topic) => {
        if (!topic.stream && !topic.observers.size && topics.get(messageId) === topic) topics.delete(messageId);
    };

    function resetCursor(o, stream) {
        clearTimer(o.timer);
        clearTimer(o.tailTimer);
        Object.assign(o, { stream, tailTimer: null, revision: 0, at: 0, text: '', epoch: 0, lens: new Map(), snapshot: false,
            inflight: null, controlSent: 0, controlAcked: 0, timer: null, delay: retryMs });
    }

    function send(o, packet) {
        try { o.send({ subscriptionId: o.id, messageId: o.stream.messageId, operationId: o.stream.operationId,
            generation: o.stream.generation, ...packet }); }
        catch (error) { reportError('[StreamSubscriptions] delivery failed', error); }
    }

    function controlsOf(o, from, to) {
        const events = o.stream.controls.slice(from, to);
        return o.level === STREAM_LEVELS.LIVE ? events : events.map(redact);
    }

    function arm(o) {
        if (!o.stream || o.timer !== null || (!o.inflight && o.controlAcked === o.controlSent)) return;
        o.timer = setTimer(() => {
            o.timer = null;
            if (!o.stream) return;
            o.delay = Math.min(o.delay * 2, maxRetryMs);
            const { inflight } = o;
            if (o.controlAcked < o.controlSent) {
                send(o, { type: 'control', events: controlsOf(o, o.controlAcked, o.controlSent) });
            }
            if (inflight && o.inflight === inflight) send(o, inflight);
            arm(o);
        }, o.delay);
    }

    // 取出游标之后的正文和草稿，并把游标推进到当前水位。
    function take(o, full) {
        const s = o.stream;
        const reset = full || o.epoch !== s.epoch;
        const parts = [];
        let size = 0;
        for (const { index, name, arguments: args } of s.drafts.values()) {
            const [n, a] = (!reset && o.lens.get(index)) || [0, 0];
            if (!reset && o.lens.has(index) && name.length === n && args.length === a) continue;
            parts.push({ index, name: name.slice(n), arguments: args.slice(a) });
            size += name.length - n + args.length - a;
        }
        let text = full ? s.session.snapshot.text : o.text;
        if (!full && 2 * (text.length + size) > maxBytes) return take(o, true);
        // 上游可能在代理对中间切片：半个字符留到下一包，后面没有正文时（工具、终态）再放出。
        const held = s.holdable && isHighSurrogate(text.charCodeAt(text.length - 1)) ? text.slice(-1) : '';
        if (held) text = text.slice(0, -1);
        const at = full ? 0 : o.at;
        const packet = { type: full ? 'snapshot' : 'delta', baseRevision: o.revision, revision: s.revision,
            control: s.controls.length, at, text, preview: reset || parts.length ? { reset, parts } : null };
        Object.assign(o, { revision: s.revision, at: at + text.length, text: held, epoch: s.epoch, snapshot: false,
            lens: new Map([...s.drafts.values()].map(d => [d.index, [d.name.length, d.arguments.length]])) });
        return packet;
    }

    function tailOf(s) {
        const { text } = s.session.snapshot;
        let from = Math.max(0, text.length - tailLength);
        if (from && isHighSurrogate(text.charCodeAt(from - 1))) from++;
        return { length: text.length, text: text.slice(from) };
    }

    // L2：同样一个在途包，且两次之间至少隔 tailMs；终态立即给出最后一次。
    function glance(o) {
        const s = o.stream;
        if (o.inflight || o.revision === s.revision || (o.tailTimer !== null && !s.ended)) return;
        const tail = tailOf(s);
        o.revision = s.revision;
        if (tail.length === o.at) return;
        o.at = tail.length;
        clearTimer(o.tailTimer);
        o.tailTimer = setTimer(() => { o.tailTimer = null; pump(o); settle(o); }, tailMs);
        o.inflight = { type: 'tail', revision: s.revision, control: s.controls.length, ...tail };
        send(o, o.inflight);
    }

    function pump(o) {
        const s = o.stream;
        if (!s) return;
        if (o.controlSent < s.controls.length) {
            const from = o.controlSent;
            o.controlSent = s.controls.length;
            send(o, { type: 'control', events: controlsOf(o, from, o.controlSent) });
        }
        if (o.level === STREAM_LEVELS.STATUS) o.revision = s.revision;
        else if (o.level === STREAM_LEVELS.TAIL) glance(o);
        else if (o.stream === s && !o.inflight && (o.snapshot || o.revision !== s.revision)) {
            o.inflight = take(o, o.snapshot || s.revision - o.revision > maxLag);
            send(o, o.inflight);
        }
        arm(o);
    }

    function settle(o) {
        const s = o.stream;
        // 已关闭的运行，观察者追平后就不再持有全文。
        if (s?.closed && !o.inflight && o.revision === s.revision && o.controlAcked === s.controls.length) resetCursor(o, null);
    }

    function acknowledge(o, message) {
        const s = o.stream;
        if (!s || message?.operationId !== s.operationId || message.generation !== s.generation) return false;
        const { revision, control } = message;
        let progress = false;
        if (Number.isSafeInteger(control) && control > o.controlAcked && control <= o.controlSent) {
            o.controlAcked = control;
            progress = true;
        }
        if (o.inflight && message.resync === true) {
            Object.assign(o, { inflight: null, snapshot: true, text: '' });
            progress = true;
        } else if (o.inflight && revision === o.inflight.revision) {
            o.inflight = null;
            progress = true;
        }
        if (progress) {
            clearTimer(o.timer);
            o.timer = null;
            o.delay = retryMs;
        }
        pump(o);
        settle(o);
        return progress;
    }

    /** 每次请求（含重试）开一个新代际；旧代际的事实、ACK 和提交随即失效。 */
    function open({ messageId, operationId, session }) {
        if (!messageId || !operationId || typeof session?.subscribe !== 'function') {
            throw new TypeError('stream source requires messageId, operationId and session');
        }
        const topic = topicOf(messageId);
        if (topic.stream?.operationId === operationId) throw new Error(`Duplicate stream operation: ${operationId}`);
        topic.stream?.detach();
        const s = { messageId, operationId, generation: ++generations, session, revision: 0, controls: [],
            drafts: new Map(), epoch: 0, holdable: false, ended: false, closed: false, detach: () => {} };
        let seen = 0, offset = 0, terminal = false, committed = false;
        const current = () => topic.stream === s;
        const publish = () => { for (const o of [...topic.observers]) if (o.stream === s) pump(o); };
        const control = (event, at = session.snapshot.text.length) => {
            s.controls.push(Object.freeze({ seq: s.controls.length + 1, revision: ++s.revision, at, event: Object.freeze(event) }));
        };
        const append = text => {
            s.revision++;
            for (const o of topic.observers) if (o.stream === s && o.level === STREAM_LEVELS.LIVE && !o.snapshot) {
                o.text += text;
                // 积压超限就丢掉增量，下次改发快照；慢观察者因此不会无限占内存。
                if (2 * o.text.length > maxBytes) { o.text = ''; o.snapshot = true; }
            }
        };
        // 段界取决于分片位置，合并后的正文无法重算，必须由事实源给出偏移。
        const markSegments = segments => {
            for (; seen < (segments?.length ?? 0); seen++) {
                const { tool_calls, receipt, content = '' } = segments[seen];
                if (tool_calls) control({ type: 'hosted_tool_calls', tool_calls }, offset);
                else {
                    if (!receipt && seen === segments.length - 1) break;
                    offset += content.length;
                    if (receipt) control({ type: 'hosted_tool_receipt' }, offset);
                }
            }
        };

        topic.stream = s;
        for (const o of topic.observers) resetCursor(o, s);
        control({ type: 'started' }, 0);
        const initial = session.snapshot;
        if (initial.text) append(initial.text);
        markSegments(initial.assistantSegments);
        const onTerminal = (type, value) => {
            terminal = true;
            s.holdable = false;
            s.ended = true;
            control({ type, terminal: value });
        };
        if (initial.terminal) onTerminal(initial.status, initial.terminal);
        else {
            const unsubscribe = session.subscribe((event, state) => {
                if (event.type === 'chunk') { s.holdable = true; append(event.text); markSegments(state.assistantSegments); }
                else if (event.type === 'hosted_tool_calls') {
                    s.holdable = false; s.drafts.clear(); s.epoch++; markSegments(state.assistantSegments);
                } else if (STREAM_TERMINALS.includes(event.type)) onTerminal(event.type, event.terminal);
                else return;
                publish();
            });
            s.detach = unsubscribe;
        }
        publish();

        const source = {
            generation: s.generation,
            preview(value) {
                if (!current() || terminal || !updateDrafts(s.drafts, value)) return false;
                if (value === null || value.replace) s.epoch++;
                s.revision++;
                publish();
                return true;
            },
            /** 其余需要可靠送达的事件（回执边界决定、保存失败等）；终态由 session.terminal 给出。 */
            control(event) {
                if (RESERVED.has(event?.type) || typeof event?.type !== 'string') throw new TypeError(`Invalid control event: ${event?.type}`);
                if (!current()) return false;
                control({ ...event });
                publish();
                return true;
            },
            /** 历史已落盘。history 是历史侧的提交水位，原样交给观察者去重；之后新订阅者应读历史。 */
            commit(history = null) {
                if (!current() || !terminal || committed) return false;
                committed = true;
                control({ type: 'committed', history });
                publish();
                return source.close();
            },
            close() {
                if (!current()) return false;
                if (!terminal) { onTerminal('discarded', { kind: 'discarded', reason: 'source-closed' }); publish(); }
                if (!current()) return false;
                s.detach();
                s.closed = true;
                topic.stream = null;
                for (const o of topic.observers) settle(o);
                prune(messageId, topic);
                return true;
            },
        };
        return Object.freeze(source);
    }

    /** 同步完成“取快照 + 登记”，中间不可能插入事实。没有活动运行时返回 null，调用方随后读历史。 */
    function subscribe(messageId, sendPacket, { level = STREAM_LEVELS.LIVE } = {}) {
        if (typeof sendPacket !== 'function') throw new TypeError('stream observer requires send');
        const topic = topics.get(messageId);
        const s = topic?.stream;
        if (!s) return null;
        const o = { id: `sub-${++subscriptions}`, level, send: sendPacket, timer: null, tailTimer: null };
        resetCursor(o, s);
        let packet;
        if (level === STREAM_LEVELS.LIVE) packet = take(o, true);
        else {
            const tail = level === STREAM_LEVELS.TAIL ? tailOf(s) : null;
            Object.assign(o, { revision: s.revision, at: tail?.length ?? 0 });
            packet = { type: 'snapshot', baseRevision: 0, revision: s.revision, control: s.controls.length, at: 0, text: '', preview: null,
                ...(tail ? { tail } : {}) };
        }
        o.controlSent = o.controlAcked = s.controls.length;
        topic.observers.add(o);
        return Object.freeze({
            subscriptionId: o.id,
            snapshot: Object.freeze({ ...packet, subscriptionId: o.id, messageId, operationId: s.operationId,
                generation: s.generation, level, controls: controlsOf(o, 0, s.controls.length) }),
            ack: message => acknowledge(o, message),
            unsubscribe() {
                if (!topic.observers.delete(o)) return false;
                resetCursor(o, null);
                prune(messageId, topic);
                return true;
            },
        });
    }

    return Object.freeze({ open, subscribe, observerCount: messageId => topics.get(messageId)?.observers.size ?? 0,
        has: messageId => Boolean(topics.get(messageId)?.stream) });
}

module.exports = { createStreamSubscriptions, STREAM_LEVELS };
