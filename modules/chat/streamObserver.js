import { STREAM_TERMINALS } from './streamSession.js';
import { updateDrafts } from './streamTerminalPayload.js';

/**
 * 一个订阅的观察端（对应 modules/services/streamSubscriptions.js）。
 * onControl：控制事件一到就按序通知，不等正文，也不重放订阅前的事件。
 * onFacts：按事实源顺序给出 chunk / hosted_tool_calls / fc_preview / 控制事件，相邻正文已合并。
 *   返回 Promise 时，正文 ACK 等它结束，由此形成背压。
 * onTail：L2 观察者的最近一段正文 { text, length }；L1、L2 不会收到 chunk。
 */
export function createStreamObserver({ ack, onReset, onFacts, onControl, onTail, reportError = (...args) => console.error(...args) }) {
    if (typeof ack !== 'function') throw new TypeError('stream observer requires ack');
    let subscriptionId = null, identity = null, disposed = false;
    let revision = 0, projected = 0, text = '', controls = [], applied = 0, held = null;
    const drafts = new Map();
    let early = [];

    const call = (listener, ...args) => {
        try { return listener?.(...args); }
        catch (error) { reportError('[StreamObserver] consumer failed', error); }
    };
    const reply = extra => {
        if (disposed) return;
        try { ack({ subscriptionId, ...identity, revision: projected, control: controls.length, ...extra }); }
        catch (error) { reportError('[StreamObserver] ack failed', error); }
    };

    function reset({ messageId, operationId, generation }) {
        identity = Object.freeze({ messageId, operationId, generation });
        revision = projected = applied = 0;
        text = '';
        controls = [];
        held = null;
        drafts.clear();
        call(onReset, identity);
    }

    function apply(packet) {
        const base = text.length;
        const added = packet.type === 'snapshot' ? packet.text.slice(base) : packet.text;
        const facts = [];
        let position = base, preview = packet.preview;
        const takeText = end => {
            if (end > position) facts.push({ type: 'chunk', text: added.slice(position - base, end - base) });
            position = Math.max(position, end);
        };
        const takePreview = () => {
            if (preview?.reset && drafts.size) { drafts.clear(); facts.push({ type: 'fc_preview', preview: null }); }
            if (preview?.parts.length) {
                updateDrafts(drafts, { parts: preview.parts });
                facts.push({ type: 'fc_preview', preview: { parts: preview.parts } });
            }
            preview = null;
        };
        text += added;
        revision = packet.revision;
        for (; applied < packet.control; applied++) {
            const { at, event } = controls[applied];
            takeText(at);
            if (event.type === 'hosted_tool_calls') drafts.clear();
            if (STREAM_TERMINALS.includes(event.type)) takePreview();
            facts.push(event);
        }
        takeText(text.length);
        takePreview();

        const { generation } = identity;
        const done = () => {
            if (disposed || identity.generation !== generation) return;
            projected = packet.revision;
            reply();
        };
        const pending = facts.length ? call(onFacts, facts, { ...identity, catchUp: packet.type === 'snapshot' }) : null;
        if (typeof pending?.then === 'function') {
            pending.then(done, error => { reportError('[StreamObserver] consumer failed', error); done(); });
        } else done();
    }

    function receive(packet) {
        if (disposed) return;
        // 推送可能早于订阅调用的返回值到达。
        if (early) { early.push(packet); return; }
        if (packet?.subscriptionId !== subscriptionId) return;
        if (packet.generation > identity.generation) reset(packet);
        if (disposed || packet.operationId !== identity.operationId) return;
        if (packet.type === 'control') {
            for (const entry of packet.events) {
                if (entry.seq !== controls.length + 1) continue;
                controls.push(entry);
                call(onControl, entry.event, { ...identity, seq: entry.seq, revision: entry.revision });
                if (disposed) return;
            }
            reply();
            if (held && held.control <= controls.length) {
                const body = held;
                held = null;
                apply(body);
            }
            return;
        }
        if (packet.type === 'tail') {
            if (packet.revision > projected) {
                projected = packet.revision;
                call(onTail, { text: packet.text, length: packet.length }, identity);
            }
            return reply();
        }
        if (packet.revision <= revision) return reply();
        if (packet.type !== 'snapshot' && (packet.baseRevision !== revision || packet.at !== text.length)) {
            return reply({ resync: true });
        }
        // 正文越过了还没收到的控制事件：先不应用，否则工具会落在错误的位置。
        if (packet.control > controls.length) { held = packet; return; }
        apply(packet);
    }

    function segments() {
        const output = [];
        let position = 0;
        const content = (end, extra) => {
            if (end > position) output.push({ content: text.slice(position, end), ...extra });
            position = end;
        };
        for (const { at, event } of controls.slice(0, applied)) {
            if (event.type === 'hosted_tool_receipt') content(at, { receipt: true });
            if (event.type !== 'hosted_tool_calls') continue;
            content(at);
            output.push({ tool_calls: event.tool_calls });
        }
        if (!output.length) return undefined;
        content(text.length);
        return output;
    }

    return Object.freeze({
        start(snapshot) {
            if (disposed) return;
            if (!early) throw new Error('stream observer already started');
            const queued = early;
            early = null;
            subscriptionId = snapshot.subscriptionId;
            reset(snapshot);
            if (disposed) return;
            controls = [...snapshot.controls];
            apply(snapshot);
            if (snapshot.tail) call(onTail, snapshot.tail, identity);
            queued.forEach(receive);
        },
        receive,
        get snapshot() {
            const find = test => controls.slice(0, applied).find(({ event }) => test(event.type))?.event;
            return { ...identity, revision, text, assistantSegments: segments(),
                drafts: [...drafts.values()].sort((a, b) => a.index - b.index).map(draft => ({ ...draft })),
                terminal: find(type => STREAM_TERMINALS.includes(type))?.terminal ?? null,
                committed: find(type => type === 'committed') ?? null };
        },
        dispose() {
            disposed = true;
            early = null;
            held = null;
            controls = [];
            applied = 0;
            text = '';
            drafts.clear();
        },
    });
}
