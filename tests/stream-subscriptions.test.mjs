import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createStreamSession } from '../modules/chat/streamSession.js';
import { createStreamObserver } from '../modules/chat/streamObserver.js';
import { updateDrafts } from '../modules/chat/streamTerminalPayload.js';

const { createStreamSubscriptions } = createRequire(import.meta.url)('../modules/services/streamSubscriptions.js');
const KEY = 'agent:a:t';
const call = (id, args = '{"q":"天气"}') => ({ id, type: 'function', function: { name: 'search', arguments: args } });
const receipt = id => `<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:${id}]>>>\n结果：晴🌤️\n<<<[VCP_TOOL_BATCH_END:${id}]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n`;

function createClock() {
    const timers = new Map();
    let now = 0, next = 0;
    return {
        setTimer(run, delay) { timers.set(++next, { run, at: now + delay }); return next; },
        clearTimer(id) { timers.delete(id); },
        get size() { return timers.size; },
        advance(ms) {
            const until = now + ms;
            for (;;) {
                const due = [...timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
                if (!due) break;
                timers.delete(due[0]);
                now = due[1].at;
                due[1].run();
            }
            now = until;
        },
    };
}

function setup(options = {}) {
    const clock = createClock();
    const hub = createStreamSubscriptions({ setTimer: clock.setTimer, clearTimer: clock.clearTimer, reportError() {}, ...options });
    let operations = 0;
    const run = (messageId = 'm') => {
        const operationId = `${messageId}:op${++operations}`;
        const session = createStreamSession({ sessionId: operationId, conversationKey: KEY });
        return { operationId, session, source: hub.open({ messageId, operationId, session }) };
    };
    // 手动投递：包和 ACK 都停在队列里，由测试决定何时送达。
    const watch = (messageId = 'm', consumer = {}, options = {}) => {
        const w = { packets: [], acks: [], tails: [], facts: [], controls: [], resets: [] };
        w.observer = createStreamObserver({
            ack: message => w.acks.push(message),
            onReset: identity => w.resets.push(identity),
            onControl: event => w.controls.push(event),
            onTail: tail => w.tails.push(tail),
            onFacts: (facts, meta) => { w.facts.push(...facts); return consumer.onFacts?.(facts, meta); },
            reportError() {},
        });
        w.sub = hub.subscribe(messageId, packet => { w.packets.push(packet); }, options);
        w.observer.start(structuredClone(w.sub.snapshot));
        w.acks.length = 0;
        w.deliver = () => { while (w.packets.length) w.observer.receive(structuredClone(w.packets.shift())); };
        w.acknowledge = () => { while (w.acks.length) w.sub.ack(w.acks.shift()); };
        w.sync = () => { while (w.packets.length || w.acks.length) { w.deliver(); w.acknowledge(); } };
        return w;
    };
    return { hub, clock, run, watch };
}
const bodies = w => w.packets.filter(p => p.type !== 'control');

test('subscribe returns a snapshot and only later facts follow it', () => {
    const { hub, run, watch } = setup();
    const { session, source, operationId } = run();
    session.pushChunk('你好');
    source.preview({ parts: [{ index: 0, name: 'sea', arguments: '{"a' }] });
    const w = watch();
    assert.equal(w.packets.length, 0);
    assert.deepEqual([w.sub.snapshot.text, w.sub.snapshot.operationId, w.sub.snapshot.revision], ['你好', operationId, 3]);
    assert.deepEqual(w.controls, []);
    session.pushChunk('世界');
    const [delta] = w.packets;
    assert.deepEqual([delta.type, delta.baseRevision, delta.revision, delta.text, delta.preview], ['delta', 3, 4, '世界', null]);
    source.preview({ parts: [{ index: 0, name: 'rch', arguments: '":1}' }] });
    w.sync();
    assert.equal(w.observer.snapshot.text, '你好世界');
    assert.deepEqual(w.observer.snapshot.drafts, [{ index: 0, name: 'search', arguments: '{"a":1}' }]);
    assert.equal(hub.subscribe('missing', () => {}), null);
});

test('packets that beat the subscribe reply are replayed after it', () => {
    const { hub, run } = setup();
    const { session } = run();
    session.pushChunk('一');
    const observer = createStreamObserver({ ack: message => sub.ack(message) });
    const sub = hub.subscribe('m', packet => observer.receive(packet));
    session.pushChunk('二');
    session.terminal('completed');
    observer.start(sub.snapshot);
    session.dispose();
    assert.equal(observer.snapshot.text, '一二');
    assert.equal(observer.snapshot.terminal.kind, 'completed');
});

test('one body packet in flight; the ACK fetches the latest revision', () => {
    const { run, watch } = setup();
    const { session } = run();
    const w = watch();
    for (const text of ['a', 'b', 'c', 'd']) session.pushChunk(text);
    assert.deepEqual(bodies(w).map(p => p.text), ['a']);
    w.deliver();
    w.acknowledge();
    assert.deepEqual(bodies(w).map(p => p.text), ['bcd']);
    w.sync();
    assert.equal(w.observer.snapshot.text, 'abcd');
});

test('a duplicate packet is acknowledged again without being applied', () => {
    const { run, watch, clock } = setup();
    const { session } = run();
    const w = watch();
    session.pushChunk('a');
    w.deliver();
    w.acks.length = 0; // ACK 丢失
    clock.advance(1000);
    w.deliver();
    assert.deepEqual(w.acks.map(a => [a.revision, a.resync]), [[2, undefined]]);
    w.sync();
    assert.equal(w.observer.snapshot.text, 'a');
    assert.equal(clock.size, 0);
});

test('a pending projection holds the body ACK but not control events', async () => {
    const { run, watch } = setup();
    const { session } = run();
    let release;
    const w = watch('m', { onFacts: () => new Promise(resolve => { release = resolve; }) });
    session.pushChunk('a');
    w.deliver();
    session.pushChunk('b');
    session.terminal('failed', { error: 'boom' });
    w.deliver();
    w.acknowledge();
    assert.deepEqual(w.controls.map(event => event.type), ['failed']);
    assert.equal(bodies(w).length, 0);
    assert.equal(w.observer.snapshot.terminal, null);
    release();
    await new Promise(setImmediate);
    w.sync();
    assert.equal(w.observer.snapshot.text, 'ab');
    assert.equal(w.observer.snapshot.terminal.error, 'boom');
});

test('byte limit, lag limit and gaps all switch to a snapshot', () => {
    for (const [options, facts] of [[{ maxBytes: 20 }, 11], [{ maxLag: 5 }, 6]]) {
        const { run, watch } = setup(options);
        const { session } = run();
        const w = watch();
        session.pushChunk('x');
        for (let i = 0; i < facts; i++) session.pushChunk('字');
        w.deliver();
        w.acknowledge();
        assert.equal(bodies(w)[0].type, 'snapshot');
        w.sync();
        assert.equal(w.observer.snapshot.text, `x${'字'.repeat(facts)}`);
        assert.equal(w.facts.filter(f => f.type === 'chunk').map(f => f.text).join(''), session.snapshot.text);
    }
    const { run, watch } = setup();
    const { session } = run();
    const w = watch();
    session.pushChunk('abc');
    const [packet] = w.packets.splice(0);
    w.observer.receive({ ...packet, baseRevision: packet.baseRevision + 1, revision: packet.revision + 1 });
    assert.equal(w.acks[0].resync, true);
    w.acknowledge();
    assert.equal(w.packets[0].type, 'snapshot');
    w.sync();
    assert.equal(w.observer.snapshot.text, 'abc');
});

test('hosted tools and receipts keep their exact position when text is coalesced', () => {
    const { run, watch } = setup();
    const { session, source } = run();
    const w = watch();
    session.pushChunk('先查');
    source.preview({ parts: [{ index: 0, name: 'search', arguments: '{' }] });
    session.pushChunk('一下');
    session.pushChunk({ vcpHostedToolCalls: [call('c1')] });
    // 收尾标记后的换行另成一片：段界由分片决定，合并后不能重算。
    const text = receipt('1');
    session.pushChunk(text.slice(0, 30));
    session.pushChunk(text.slice(30, -1));
    session.pushChunk('\n晴天');
    session.pushChunk({ vcpHostedToolCalls: [call('c2')] });
    source.control({ type: 'tool_receipt', boundary: 9 });
    session.terminal('completed', { usage: { total: 1 } });
    assert.equal(bodies(w).length, 1);
    assert.deepEqual(w.packets.flatMap(p => p.events ?? []).map(e => e.event.type),
        ['hosted_tool_calls', 'hosted_tool_receipt', 'hosted_tool_calls', 'tool_receipt', 'completed']);
    w.sync();
    assert.deepEqual(w.observer.snapshot.assistantSegments, session.snapshot.assistantSegments);
    assert.deepEqual(w.facts.map(f => f.type), ['started', 'chunk', 'chunk', 'hosted_tool_calls', 'chunk', 'hosted_tool_receipt',
        'chunk', 'hosted_tool_calls', 'tool_receipt', 'completed']);
    const late = watch();
    assert.deepEqual(late.observer.snapshot.assistantSegments, session.snapshot.assistantSegments);
    assert.deepEqual(late.controls, []);
});

test('body waits when a control event before it was lost, then resumes after the retry', () => {
    const { run, watch, clock } = setup();
    const { session } = run();
    const w = watch();
    session.pushChunk({ vcpHostedToolCalls: [call('c1')] });
    w.packets.shift();
    w.deliver();
    assert.equal(w.observer.snapshot.assistantSegments, undefined);
    clock.advance(1000);
    w.sync();
    assert.deepEqual(w.controls.map(e => e.type), ['hosted_tool_calls']);
    assert.deepEqual(w.observer.snapshot.assistantSegments, session.snapshot.assistantSegments);
    assert.equal(clock.size, 0);
});

test('a surrogate pair split across chunks is never shown in halves', () => {
    const { run, watch } = setup();
    const { session } = run();
    session.pushChunk('甲\ud83d');
    const w = watch();
    assert.equal(w.observer.snapshot.text, '甲');
    session.pushChunk('\ude00乙\ud83d');
    w.sync();
    assert.equal(w.observer.snapshot.text, '甲😀乙');
    session.terminal('completed');
    w.sync();
    assert.equal(w.observer.snapshot.text, session.snapshot.text);
});

test('a slow or throwing observer does not hold back the others', () => {
    const { hub, run, watch } = setup();
    const { session } = run();
    hub.subscribe('m', () => { throw new Error('window gone'); });
    const slow = watch(), fast = watch();
    for (let i = 0; i < 50; i++) { session.pushChunk(`${i},`); fast.sync(); }
    assert.equal(fast.observer.snapshot.text, session.snapshot.text);
    assert.equal(bodies(slow).length, 1);
    slow.sync();
    assert.equal(slow.observer.snapshot.text, session.snapshot.text);
});

test('no body leaves without observers, and unsubscribing releases timers and state', () => {
    const { hub, run, watch, clock } = setup();
    const { session, source } = run();
    session.pushChunk('a');
    const w = watch();
    session.pushChunk('b');
    assert.equal(clock.size, 1);
    const [late] = w.packets.splice(0);
    assert.equal(w.sub.unsubscribe(), true);
    assert.equal(w.sub.unsubscribe(), false);
    assert.equal(clock.size, 0);
    assert.equal(hub.observerCount('m'), 0);
    assert.equal(w.sub.ack({ ...late, control: 1 }), false);
    session.pushChunk('c');
    session.terminal('completed');
    clock.advance(60000);
    assert.equal(w.packets.length, 0);
    source.commit();
    assert.equal(hub.has('m'), false);
});

test('a new generation invalidates old facts, ACKs, terminals and commits', () => {
    const { run, watch } = setup();
    const old = run();
    const w = watch();
    old.session.pushChunk('旧');
    const stale = w.packets.splice(0);
    w.observer.receive(stale[0]);
    const oldAck = w.acks.shift();
    const next = run();
    old.session.pushChunk('旧尾');
    old.session.terminal('completed');
    assert.equal(old.source.preview({ parts: [] }), false);
    assert.equal(old.source.control({ type: 'tool_receipt' }), false);
    assert.equal(old.source.commit(), false);
    assert.equal(old.source.close(), false);
    next.session.pushChunk('新');
    assert.equal(w.sub.ack(oldAck), false);
    assert.equal(bodies(w).length, 1);
    w.deliver();
    w.observer.receive({ ...stale[0], revision: 99 });
    w.observer.receive({ ...stale[0], type: 'control', events: [{ seq: 2, revision: 9, at: 0, event: { type: 'completed' } }] });
    w.sync();
    assert.equal(w.observer.snapshot.operationId, next.operationId);
    assert.equal(w.observer.snapshot.text, '新');
    assert.equal(w.observer.snapshot.terminal, null);
    assert.deepEqual(w.resets.map(r => r.operationId), [old.operationId, next.operationId]);
    assert.equal(w.controls.filter(e => e.type === 'completed').length, 0);
});

test('commit is accepted once, reaches lagging observers and then hands over to history', () => {
    const { hub, run, watch } = setup();
    const { session, source } = run();
    const w = watch();
    session.pushChunk('a');
    session.pushChunk('b');
    assert.equal(source.commit('h1'), false);
    session.terminal('completed');
    assert.equal(source.control({ type: 'persist_failed', error: 'disk' }), true);
    assert.equal(source.commit('h1'), true);
    assert.equal(source.commit('h2'), false);
    assert.equal(hub.subscribe('m', () => {}), null);
    w.sync();
    assert.equal(w.observer.snapshot.text, 'ab');
    assert.deepEqual(w.controls.map(e => e.type), ['completed', 'persist_failed', 'committed']);
    assert.equal(w.observer.snapshot.committed.history, 'h1');
    assert.throws(() => run().source.control({ type: 'completed' }), TypeError);
});

test('closing an unfinished run reports it as discarded', () => {
    const { run, watch } = setup();
    const { session, source } = run();
    const w = watch();
    session.pushChunk('a');
    source.close();
    w.sync();
    assert.equal(w.observer.snapshot.terminal.kind, 'discarded');
});

function random(seed) {
    let a = seed >>> 0;
    const next = () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), a | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return { chance: p => next() < p, int: n => Math.floor(next() * n), pick: list => list[Math.floor(next() * list.length)] };
}

test('random interleavings converge to the exact source', () => {
    const seen = { snapshot: 0, delta: 0, retries: 0, resync: 0, dropped: 0, idle: 0 };
    for (let seed = 1; seed <= 400; seed++) {
        const r = random(seed);
        const { hub, clock, run } = setup({ maxBytes: r.pick([24, 120, 4000]), maxLag: r.pick([4, 1000]) });
        const loss = r.pick([0, 0.1, 0.4]);
        let sends = 0;
        const observers = new Set();
        const wire = []; // 乱序、丢失、重复都可能
        const transmit = run => {
            if (r.chance(loss)) seen.dropped++;
            else { wire.push(run); if (r.chance(loss / 2)) wire.push(run); }
        };
        const add = () => {
            const w = { controls: [], expected: [], text: '' };
            w.observer = createStreamObserver({
                ack: message => { if (message.resync) seen.resync++; transmit(() => w.sub.ack(message)); },
                onReset: () => { w.text = ''; w.controls = []; },
                onControl: event => w.controls.push(event),
                onFacts: facts => { for (const f of facts) if (f.type === 'chunk') w.text += f.text; },
                reportError: (_m, error) => { throw error; },
            });
            const sub = hub.subscribe('m', packet => {
                sends++;
                assert.ok(observers.has(w), `seed ${seed}: sent after unsubscribe`);
                if (packet.type !== 'control') {
                    seen[packet.type]++;
                    if (w.lastBody === packet.revision) seen.retries++;
                    w.lastBody = packet.revision;
                }
                const copy = structuredClone(packet);
                transmit(() => w.observer.receive(copy));
            });
            if (!sub) return;
            w.sub = sub;
            w.from = { generation: sub.snapshot.generation, seq: sub.snapshot.controls.length };
            observers.add(w);
            const first = structuredClone(sub.snapshot);
            if (r.chance(0.5)) w.observer.start(first);
            else wire.push(() => w.observer.start(first)); // 订阅返回值晚于推送
        };
        const remove = w => { observers.delete(w); w.sub.unsubscribe(); w.observer.dispose(); };

        let current, truth;
        const begin = () => {
            current = run();
            truth = { text: '', drafts: new Map(), events: ['started'], ended: false };
        };
        begin();
        const stream = [];
        const refill = () => {
            const id = r.int(1000);
            const body = `第${id}段😀中文🌤️ascii` + (r.chance(0.4) ? '👨‍👩‍👧' : '');
            const parts = [];
            const cut = text => { for (let i = 0; i < text.length;) { const n = 1 + r.int(9); parts.push(text.slice(i, i + n)); i += n; } };
            cut(body);
            if (r.chance(0.4)) { parts.push({ calls: [call(`c${id}`)] }); cut(receipt(id)); }
            stream.push(...parts);
        };
        const step = () => {
            const before = sends, idle = !observers.size;
            if (truth.ended) {
                if (r.chance(0.3)) begin();
                return;
            }
            if (r.chance(0.02)) { stream.length = 0; begin(); }
            else if (r.chance(0.02)) {
                const kind = r.pick(['completed', 'failed', 'cancelled']);
                current.session.terminal(kind, { error: 'e' });
                truth.events.push(kind);
                truth.ended = true;
                stream.length = 0;
            } else if (r.chance(0.2)) {
                const preview = r.chance(0.1) ? null : { ...(r.chance(0.2) ? { replace: true } : {}),
                    parts: [{ index: r.int(3), name: r.pick(['查', 's']), arguments: r.pick(['{"', '天气😀', '}']) }] };
                current.source.preview(preview);
                updateDrafts(truth.drafts, preview);
            } else if (r.chance(0.05)) {
                current.source.control({ type: 'tool_receipt', n: r.int(9) });
                truth.events.push('tool_receipt');
            } else {
                if (!stream.length) refill();
                const item = stream.shift();
                if (item.calls) {
                    current.session.pushChunk({ vcpHostedToolCalls: item.calls });
                    truth.drafts.clear();
                    truth.events.push('hosted_tool_calls');
                } else { current.session.pushChunk(item); truth.text += item; }
            }
            if (idle) { seen.idle++; assert.equal(sends, before, `seed ${seed}: sent without observers`); }
        };

        for (let i = 0; i < 250; i++) {
            const action = r.int(10);
            if (action < 5) step();
            else if (action < 8) { if (wire.length) wire.splice(r.chance(0.7) ? 0 : r.int(wire.length), 1)[0](); }
            else if (action === 8) clock.advance(r.int(3000));
            else if (r.chance(0.5)) { if (observers.size < 4) add(); }
            else if (observers.size) remove(r.pick([...observers]));
        }
        if (!observers.size) add();
        if (!truth.ended) {
            current.session.terminal('completed');
            truth.events.push('completed');
        }
        // 收敛阶段仍按同一丢包率重试。
        for (let i = 0; i < 400 && (wire.length || clock.size); i++) {
            while (wire.length) wire.shift()();
            clock.advance(8000);
        }
        assert.equal(clock.size, 0, `seed ${seed}: did not settle`);
        assert.equal(current.session.snapshot.text, truth.text);
        for (const w of observers) {
            const view = w.observer.snapshot;
            assert.equal(view.operationId, current.operationId, `seed ${seed}`);
            assert.equal(view.text, truth.text, `seed ${seed}`);
            assert.equal(w.text, truth.text, `seed ${seed}: facts`);
            assert.deepEqual(view.assistantSegments, current.session.snapshot.assistantSegments, `seed ${seed}`);
            assert.deepEqual(view.drafts, [...truth.drafts.values()].sort((a, b) => a.index - b.index), `seed ${seed}`);
            assert.equal(view.terminal.kind, truth.events.at(-1));
            // 订阅后的控制事件恰好各一次、顺序不变。
            const all = hub.subscribe('m', () => {});
            const from = w.from.generation === current.source.generation ? w.from.seq : 0;
            assert.deepEqual(w.controls, all.snapshot.controls.slice(from).map(entry => entry.event), `seed ${seed}`);
            all.unsubscribe();
            assert.deepEqual(all.snapshot.controls.map(e => e.event.type).filter(t => t !== 'hosted_tool_receipt'), truth.events);
        }
        [...observers].forEach(remove);
        assert.equal(hub.observerCount('m'), 0);
        assert.equal(clock.size, 0);
    }
    for (const [name, count] of Object.entries(seen)) assert.ok(name === 'resync' || count > 0, `${name} never exercised`);
});

test('L1 只有状态：不发正文、位置、工具参数和终稿，错误只留文字', () => {
    const { run, watch } = setup();
    const { session, source } = run();
    session.pushChunk('订阅前');
    const w = watch('m', {}, { level: 1 });
    assert.deepEqual([w.sub.snapshot.text, w.sub.snapshot.level, w.sub.snapshot.tail], ['', 1, undefined]);
    session.pushChunk('正文'.repeat(500));
    session.pushChunk({ vcpHostedToolCalls: [call('c1', '{"密":1}')] });
    source.control({ type: 'persist_failed', error: '磁盘已满' });
    session.terminal('failed', { kind: 'failed', error: new Error('断线'), fullResponse: '不该出现' });
    const wire = JSON.stringify(w.packets);
    w.sync();
    source.commit();
    w.sync();
    assert.equal(/正文|密|不该出现/.test(wire), false);
    assert.equal(w.packets.length, 0);
    assert.deepEqual(w.controls, [{ type: 'hosted_tool_calls' }, { type: 'persist_failed', error: '磁盘已满' },
        { type: 'failed', error: '断线' }, { type: 'committed' }]);
});

test('L2 每 500 毫秒最多一包尾部，未确认不再发，终态立即给出最后一次', () => {
    const { run, watch, clock } = setup();
    const { session, source } = run();
    const w = watch('m', {}, { level: 2 });
    const tails = () => bodies(w).length;
    for (let i = 0; i < 100; i++) session.pushChunk(`${i % 10}`);
    assert.equal(tails(), 1);
    w.sync();
    for (let i = 0; i < 300; i++) session.pushChunk('字');
    assert.equal(tails(), 0, '间隔未到');
    clock.advance(500);
    assert.equal(tails(), 1);
    assert.deepEqual([bodies(w)[0].text.length, bodies(w)[0].length], [120, 400]);
    session.pushChunk('窗口卡住期间');
    w.packets.length = 0;
    clock.advance(500);
    assert.equal(tails(), 0, '未确认前不再取新尾部');
    clock.advance(500);
    assert.equal(tails(), 1, '只重发同一包');
    w.sync();
    w.sync();
    session.pushChunk('完');
    session.terminal('completed', { kind: 'completed' });
    w.sync();
    source.commit();
    w.sync();
    assert.equal(w.tails.at(-1).text.endsWith('窗口卡住期间完'), true);
    assert.equal(w.tails.at(-1).length, 407);
    clock.advance(20000);
    assert.equal(clock.size, 0);
});

test('L2 尾部不从半个字符开始', () => {
    const { run, watch } = setup({ tailLength: 3 });
    const { session } = run();
    session.pushChunk('甲🌤乙丙');
    assert.equal(watch('m', {}, { level: 2 }).tails[0].text, '乙丙');
});

test('不同层级互不影响：卡住的 L1、L2 不拖慢 L3，L3 仍收到完整正文', () => {
    const { run, watch } = setup();
    const { session, source } = run();
    const status = watch('m', {}, { level: 1 }), tail = watch('m', {}, { level: 2 }), live = watch();
    for (let i = 0; i < 50; i++) { session.pushChunk(`片${i}`); live.sync(); }
    session.terminal('completed', { kind: 'completed' });
    source.commit();
    live.sync();
    assert.equal(live.observer.snapshot.text, Array.from({ length: 50 }, (_, i) => `片${i}`).join(''));
    assert.equal(bodies(status).length, 0);
    assert.equal(bodies(tail).length, 1);
    status.sync();
    tail.sync();
    assert.equal(tail.tails.at(-1).length, live.observer.snapshot.text.length);
});
