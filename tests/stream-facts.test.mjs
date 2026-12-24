import test from 'node:test';
import assert from 'node:assert/strict';
import { createStreamFacts } from '../modules/chat/streamFacts.js';
import { createToolBoundaryTracker } from '../modules/chat/toolBoundaryTracker.js';
import { createStreamSession } from '../modules/chat/streamSession.js';
import { createNativeToolCallStream } from '../modules/chat/nativeToolCallStream.js';
import { buildTerminalPayload, updateDrafts } from '../modules/chat/streamTerminalPayload.js';
import { splitLeadingReceipt } from '../modules/chat/hostedToolHistory.js';
import { collectToolProtocolDomains, findToolReturnBoundary } from '../modules/renderer/toolReturnBoundary.js';
import { estimateTextTokens } from '../modules/chat/contextCompactionService.js';
import lanes from '../modules/services/chatStreamLane.js';

const SEEDS = Number(process.env.STREAM_FACTS_SEEDS) || 400;
const OFFSET = Number(process.env.STREAM_FACTS_OFFSET) || 0;

function random(seed) {
    let state = (seed + 1) * 0x9e3779b1 >>> 0;
    const next = () => {
        state = state + 0x6d2b79f5 >>> 0;
        let t = Math.imul(state ^ state >>> 15, 1 | state);
        t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
        return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
    return { next, int: n => Math.floor(next() * n), pick: list => list[Math.floor(next() * list.length)] };
}

const delta = (d, extra) => ({ choices: [{ index: 0, delta: d, ...extra }] });
const START = '<<<[TOOL_REQUEST]>>>', END = '<<<[END_TOOL_REQUEST]>>>';
const RESULT = '[[VCP调用结果信息汇总:', RESULT_END = 'VCP调用结果结束]]';
const batch = (id, body, closed = true) => `<<<[VCP_TOOL_BATCH_START:${id}]>>>${body}${closed ? `<<<[VCP_TOOL_BATCH_END:${id}]>>>` : ''}`;
const role = text => `\n<<<[ROLE_DIVIDE_USER]>>>\n${text}\n<<<[END_ROLE_DIVIDE_USER]>>>\n`;

/** 现有实现逐片推进：会话 + 草稿 + 消费端的边界判断。 */
function legacy() {
    const session = createStreamSession({ sessionId: 'op', conversationKey: 'k' });
    const native = createNativeToolCallStream();
    const drafts = new Map();
    let calls = [], pending = null, lastReceiptEnd = 0;
    const accept = value => {
        session.pushChunk(value);
        const text = session.snapshot.text;
        if (value.vcpHostedToolCalls) {
            drafts.clear();
            calls = [...calls, ...value.vcpHostedToolCalls];
            pending = text.length;
        } else if (pending !== null) {
            const sealed = splitLeadingReceipt(text.slice(pending));
            if (sealed) {
                lastReceiptEnd = pending + sealed.receipt.length + sealed.raw.indexOf(sealed.receipt);
                pending = null;
            }
        }
    };
    return {
        session, drafts,
        push(chunk) {
            if (Object.hasOwn(chunk ?? {}, 'vcp_fc_preview')) updateDrafts(drafts, chunk.vcp_fc_preview);
            else for (const value of native.push(chunk)) accept(value);
        },
        get boundary() {
            if (pending !== null || native.hasPending()) return 0;
            const boundary = findToolReturnBoundary(session.snapshot.text);
            return boundary >= lastReceiptEnd ? boundary : 0;
        },
        get liveTokens() {
            const all = native.hasPending() ? calls.concat(native.snapshotPending()) : calls;
            return estimateTextTokens(session.snapshot.text) + (all.length ? estimateTextTokens(JSON.stringify(all)) : 0);
        },
        finish(terminal) {
            for (const value of native.flush()) accept(value);
            session.terminal(terminal.kind, terminal);
            return buildTerminalPayload(session.snapshot.terminal, session.snapshot, drafts, 'op');
        },
    };
}

function oracleRegions(text) {
    const { ranges, requests: asked, codes } = collectToolProtocolDomains(text);
    const requests = asked.map(({ start, end }) => ({ type: 'request', start, end, closed: true }));
    const domains = [...codes, ...requests];
    return [...ranges.filter(range => !domains.some(domain => range.start >= domain.start && range.start < domain.end))
        .map(({ start, end, closed }) => ({ type: 'receipt', start, end, closed })), ...requests]
        .sort((a, b) => a.start - b.start);
}

function assertSame(facts, old, label) {
    const { text, assistantSegments, chunkCount } = old.session.snapshot;
    assert.equal(facts.text, text, `${label} text`);
    assert.deepEqual(facts.assistantSegments, assistantSegments, `${label} segments`);
    assert.equal(facts.chunkCount, chunkCount, `${label} chunks`);
    assert.equal(facts.textBoundary, findToolReturnBoundary(text), `${label} text boundary`);
    assert.equal(facts.boundary, old.boundary, `${label} boundary`);
    assert.equal(facts.tokens.live, old.liveTokens, `${label} tokens`);
    assert.deepEqual(facts.drafts, [...old.drafts.values()].sort((a, b) => a.index - b.index), `${label} drafts`);
}

/** 封存段不可改写，且与活动尾首尾相接、无损覆盖原文。 */
function trackSealed(facts) {
    const seen = [];
    return () => {
        const view = facts.view(seen.length);
        seen.push(...view.segments);
        let offset = 0;
        for (const segment of seen) {
            assert.equal(segment.start, offset);
            if (segment.type === 'tool_calls') assert.equal(segment.end, offset);
            else assert.equal(segment.content.length, segment.end - segment.start);
            offset = segment.end;
        }
        assert.equal(view.tailStart, offset);
        assert.equal(offset + view.tail.length, facts.length);
        assert.equal(seen.map(segment => segment.content ?? '').join('') + view.tail, facts.text);
    };
}

// ── 文本层：最碎的协议片段随机拼接，逐片与全文扫描比较 ──────────────────
const FRAGMENTS = [
    START, END, '<<[END_TOOL_REQUEST]>>', `\`${START}\``, `${END}\``, 'tool_name:「始」Demo「末」', 'content:「始」', '「末」', '「始ESCAPE」', '「末ESCAPE」', 'x:{始}', '{末}',
    batch('1', 'data'), batch('1', '', false), '<<<[VCP_TOOL_BATCH_END:1]>>>', '<<<[VCP_TOOL_BATCH_START:', '2]>>>', '<<<[VCP_TOOL_BATCH_END:2]>>>',
    RESULT, RESULT_END, `${RESULT}\nok\n${RESULT_END}`, `${RESULT}\n- 工具名称: A\n${RESULT_END}\n`,
    '<<<[ROLE_DIVIDE_USER]>>>', '<<<[END_ROLE_DIVIDE_USER]>>>', '`', '``', '```', '~~~', '\n```js\n', '\n```\n', '\n~~~\n', '(´；ω；`)', '(・`ω´・)',
    '\n', '\n', '\n', '\n\n', '\r\n', '\r\n\r\n', ' ', '  \n', '正文。', 'abc', '😀', '<', '[', '>', '"',
];

function slices(text, rng) {
    const out = [];
    const mode = rng.int(4);
    for (let at = 0; at < text.length;) {
        const size = mode === 0 ? 1 : mode === 1 ? 1 + rng.int(7) : mode === 2 ? 1 + rng.int(60) : rng.pick([1, 2, 5, 400]);
        out.push(text.slice(at, at + size));
        at += size;
    }
    return out;
}

test('任意协议片段、任意切片下，增量边界逐片等于对全文扫描', () => {
    let nonzero = 0;
    for (let seed = OFFSET; seed < OFFSET + SEEDS * 5; seed++) {
        const rng = random(seed);
        // 只取少数几种片段反复拼接，才容易碰到配对、嵌套和回溯改写。
        const palette = Array.from({ length: 3 + rng.int(9) }, () => rng.pick(FRAGMENTS));
        const text = Array.from({ length: 5 + rng.int(30) }, () => rng.pick(rng.int(4) ? palette : FRAGMENTS)).join('');
        const tracker = createToolBoundaryTracker();
        const lazy = createToolBoundaryTracker({ lazy: true });
        let received = '';
        for (const chunk of slices(text, rng)) {
            received += chunk;
            tracker.append(chunk);
            lazy.append(chunk);
            const expected = findToolReturnBoundary(received);
            if (expected) nonzero++;
            assert.equal(lazy.boundary, expected, `lazy seed ${seed} at ${received.length}: ${JSON.stringify(received)}`);
            assert.equal(tracker.boundary, expected, `seed ${seed} at ${received.length}: ${JSON.stringify(received)}`);
        }
        const settled = tracker.settled;
        assert.deepEqual(tracker.regions, oracleRegions(text).filter(item => item.start < settled), `seed ${seed} settled regions ${JSON.stringify(text)}`);
        tracker.finish();
        lazy.finish();
        assert.deepEqual(lazy.regions, oracleRegions(text), `lazy seed ${seed} final regions ${JSON.stringify(text)}`);
        assert.equal(lazy.boundary, findToolReturnBoundary(text), `lazy seed ${seed} final`);
        assert.deepEqual(tracker.regions, oracleRegions(text), `seed ${seed} final regions ${JSON.stringify(text)}`);
        assert.equal(tracker.boundary, findToolReturnBoundary(text), `seed ${seed} final`);
    }
    assert.ok(nonzero > SEEDS, `边界样本太少：${nonzero}`);
});

// ── 协议层：正文、多槽 FC、预览、回执、失败与取消 ─────────────────────────
function scenario(rng) {
    const events = [];
    const say = text => { for (const part of slices(text, rng)) events.push(rng.int(5) ? delta({ content: part }) : rng.pick([part, { content: part }, { delta: { content: part } }])); };
    const body = () => rng.pick(['结果一\n', 'x'.repeat(rng.int(3000)), `${RESULT}\n旧结果\n${RESULT_END}`, '含 `反引号` 与 ```\n', '😀长\n\n行', `${START}字面量${END}`]);
    const prose = () => rng.pick(['先看一下。\n', '好的，继续。\n\n', '`代码` 说明\n', '```js\nconst a = 1;\n```\n', '😀🎉', ' ', '\n', '未闭合 ` 反引号', '<<<[']);
    let id = 0;
    const receipt = () => {
        const text = batch(rng.pick([String(++id), `t-${id}`]), body(), rng.int(12) !== 0);
        return rng.int(2) ? role(text) : rng.pick(['', '\n']) + text + rng.pick(['', '\n', '尾随']);
    };
    const callFields = () => ({ name: 'vcptools', args: rng.pick([
        JSON.stringify({ tool_name: '搜索', query: '中文😀"引号"\n换行' }), JSON.stringify({ tool_name: 'File', content: 'line\n'.repeat(rng.int(200)) }),
        '{"tool_name":"Bad"', '[]', '{}',
    ]) });
    const round = () => {
        const count = 1 + rng.int(4);
        const calls = Array.from({ length: count }, (_, index) => ({ index, id: rng.int(15) ? `c${++id}` : 'dup', ...callFields() }));
        if (rng.int(2)) {
            for (const call of calls) for (const part of slices(call.args, rng).slice(0, 40)) {
                events.push({ vcp_fc_preview: { parts: [{ index: call.index, id: call.id, name: '', arguments: part }], replace: rng.int(9) === 0 } });
            }
            if (rng.int(5) === 0) events.push({ vcp_fc_preview: null });
            if (rng.int(8) === 0) events.push({ vcp_fc_preview: { parts: 'bad' } }, { vcp_fc_preview: { parts: [{ index: -1, arguments: 'x' }, null] } });
        }
        if (rng.int(6) === 0) return; // 预览后被取消，没有正式调用
        const shape = rng.int(4);
        if (shape === 0) {
            events.push({ choices: [{ index: 0, message: { tool_calls: calls.map(call => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.args } })) } }] });
        } else {
            for (const call of calls) events.push(delta({ tool_calls: [{ index: call.index, id: call.id, type: 'function', function: { name: call.name, arguments: '' } }] }));
            // 各槽交错到达，切片可落在代理对中间。
            const parts = calls.flatMap(call => slices(call.args, rng).map((text, order) => ({ index: call.index, text, order })))
                .sort((a, b) => a.order - b.order);
            for (const part of parts) events.push(delta({ tool_calls: [{ index: part.index, function: { arguments: part.text } }] }));
            if (shape === 1) events.push(delta({}, { finish_reason: 'tool_calls' }));
            if (shape === 2) events.push(delta({ vcp_tool_calls_complete: true }));
        }
        if (rng.int(10)) say(receipt());
    };
    for (let turn = 1 + rng.int(6); turn--;) {
        const kind = rng.int(5);
        if (kind < 2) say(prose());
        else if (kind < 4) round();
        else {
            say(`${START}\ntool_name:「始」Demo「末」,\ncontent:「始」${prose()}「末」\n${END}\n`);
            say(rng.int(2) ? receipt() : `${RESULT}\n${prose()}\n${RESULT_END}\n`);
        }
        if (rng.int(6) === 0) events.push({ error: 'json_parse_error', raw: 'x' }, { usage: { prompt_tokens: 1 } }, { choices: [{ index: 1, delta: { content: '另一路' } }] });
    }
    return events;
}

const TERMINALS = [
    { kind: 'completed', usage: { prompt_tokens: 10, completion_tokens: 2 } }, { kind: 'completed', fullResponse: '服务端全文' },
    { kind: 'failed', error: new Error('连接断开') }, { kind: 'failed', error: '超时' }, { kind: 'cancelled', reason: 'user-stop' }, { kind: 'discarded', reason: 'x' },
];

test('完整协议回放：逐片段落、草稿、边界、估算与终稿逐项等于现有实现', () => {
    let hosted = 0, receipts = 0, boundaries = 0, interrupted = 0;
    for (let seed = OFFSET; seed < OFFSET + SEEDS; seed++) {
        const rng = random(seed);
        const events = scenario(rng);
        // 突然结束：一部分样本只收到前半段。
        if (rng.int(3) === 0) events.length = rng.int(events.length + 1);
        const facts = createStreamFacts({ operationId: 'op' });
        const old = legacy();
        const checkSealed = trackSealed(facts);
        const every = events.length > 400 ? 7 : 1;
        events.forEach((event, index) => {
            const before = facts.revision;
            assert.equal(facts.push(event), facts.revision > before);
            old.push(event);
            if (index % every === 0 || index > events.length - 20) { assertSame(facts, old, `seed ${seed} event ${index}`); checkSealed(); }
            if (facts.boundary) boundaries++;
        });
        const terminal = rng.pick(TERMINALS);
        const expected = old.finish(terminal);
        assert.equal(facts.finish(terminal), true);
        assert.deepEqual(facts.terminalPayload(), expected, `seed ${seed} terminal`);
        assertSame(facts, old, `seed ${seed} end`);
        checkSealed();
        assert.equal(facts.tail, '');
        assert.deepEqual(facts.regions, oracleRegions(facts.text), `seed ${seed} regions`);
        const revision = facts.revision;
        assert.equal(facts.push(delta({ content: '迟到' })), false);
        assert.equal(facts.finish({ kind: 'failed' }), false);
        assert.equal(facts.revision, revision);
        for (const segment of expected.assistantSegments ?? []) {
            if (segment.tool_calls) hosted++;
            if (segment.receipt) receipts++;
            if (segment.tool_call_draft) interrupted++;
        }
    }
    for (const count of [hosted, receipts, boundaries, interrupted]) assert.ok(count > SEEDS / 20, `样本覆盖不足：${[hosted, receipts, boundaries, interrupted]}`);
});

test('终稿等于 Main 数据通道生成的 terminalMessage', () => {
    for (let seed = 0; seed < 60; seed++) {
        const rng = random(seed + 9000);
        const events = scenario(rng);
        const lane = lanes.createDataLane({
            id: 'm', operationId: 'op', key: 'k', scope: { itemId: 'a', topicId: 't' }, controller: new AbortController(), since: 1,
        }, { send() {}, history: [], config: {}, enabled: false, context: {}, admission: { queuePreview: () => [] } });
        const facts = createStreamFacts({ operationId: 'op' });
        for (const event of events) { lane.write(event, 10); facts.push(event); }
        const kind = rng.pick(['completed', 'failed', 'cancelled']);
        const { terminalMessage } = lane.finish(kind === 'cancelled' ? { cancelled: true, type: 'end' }
            : kind === 'failed' ? { type: 'error', error: '断开' } : { type: 'end' });
        facts.finish(kind === 'cancelled' ? { kind, reason: 'user-stop' } : kind === 'failed' ? { kind, error: '断开' } : { kind });
        const payload = facts.terminalPayload();
        assert.deepEqual(payload.assistantSegments, terminalMessage.assistantSegments, `seed ${seed}`);
        if (payload.assistantSegments || payload.fullResponse.trim()) assert.equal(payload.fullResponse, terminalMessage.content);
    }
});

test('Main 数据通道改用统一事实后，逐片的包、决定、压缩状态和终稿与旧扫描相同', context => {
    let clock = 0, step = 30;
    context.mock.method(performance, 'now', () => clock += step);
    const replay = (events, options, extra) => {
        const seen = { text: [], decisions: [], compression: [] };
        let count = 0;
        const lane = lanes.createDataLane({
            id: 'm', operationId: 'op', key: 'k', scope: { itemId: 'a', topicId: 't' }, controller: new AbortController(), since: 1, hosted: options.hosted,
        }, {
            history: [{ id: 'u', role: 'user', content: '问' }], config: { contextTokenLimit: options.limit }, enabled: true, context: {},
            admission: { queuePreview: () => options.queued ? [{ scope: { itemType: 'agent', itemId: 'a', topicId: 't' }, state: 'queued' }] : [] },
            handoff: { setCompression: value => seen.compression.push([count, value]) },
            send: packet => { seen.text.push(...packet.chunks); if (packet.decision) seen.decisions.push([count, packet.decision]); },
            onDecision: () => options.accept, ...extra,
        });
        for (const event of events) { count++; lane.write(event, options.size(event)); }
        seen.live = lane.session?.snapshot;
        seen.terminal = lane.finish(options.terminal);
        return seen;
    };
    const total = Math.ceil(SEEDS / 5); // 旧扫描在凑批样本里很慢
    let decided = 0, compressed = 0, reports = 0, faults = 0;
    const warnings = [];
    context.mock.method(console, 'warn', (...args) => warnings.push(args));
    const faulty = fault => input => {
        const step = run => {
            if (fault.left-- !== 0) return run();
            fault.hit = true;
            if (fault.late) run();
            throw new TypeError('不可外泄');
        };
        return step(() => {
            const facts = createStreamFacts(input);
            return new Proxy({}, { get: (_, key) => typeof facts[key] === 'function'
                ? (...args) => step(() => facts[key](...args)) : step(() => facts[key]) });
        });
    };
    for (let seed = OFFSET; seed < OFFSET + total; seed++) {
        const rng = random(seed + 50_000);
        const events = scenario(rng);
        step = rng.int(4) ? 30 : 0; // 0：同一时刻到达，由通道自己凑批
        const options = {
            limit: rng.pick([1e6, 20, 200, 2000]), queued: rng.int(2) === 0, accept: rng.pick([false, undefined]), hosted: rng.int(3) === 0,
            size: event => Buffer.byteLength(JSON.stringify(event) ?? ''),
            terminal: rng.pick([{ type: 'end', usage: { prompt_tokens: 5 } }, { type: 'error', error: '断开' }, { type: 'end', cancelled: true }]),
        };
        const old = replay(events, options, {});
        const { live, ...now } = replay(events, options, { facts: true });
        // 凑批时，何时发出取决于有没有提前刷新；取消会丢下没发出的那一批（终稿里都有）。
        const same = ({ live: _, compression, text, ...rest }) => step ? { ...rest, compression, text }
            : options.terminal.cancelled ? rest : { ...rest, text };
        assert.deepEqual(same(now), same(old), `seed ${seed}`);
        assert.deepEqual(live, options.hosted ? old.live : undefined, `seed ${seed} session`);
        const { live: _, ...both } = replay(events, options, { facts: true, factsShadow: report => {
            reports++;
            assert.equal(report.diffCount, 0, `seed ${seed} ${JSON.stringify(report)}`);
            assert.equal(report.failure, null);
        } });
        assert.deepEqual(same(both), same(old), `seed ${seed} shadow`);
        // 增量解析在随机一步抛错（该步可能已做了一半）：结果仍与旧扫描相同，只警告一次。
        warnings.length = 0;
        const fault = { left: rng.int(rng.pick([3, 30, 3 * events.length + 5])), late: rng.int(2) === 0, hit: false };
        const { live: hostedLive, ...hurt } = replay(events, options, { facts: faulty(fault), ...(rng.int(4) ? {} : { factsShadow: () => {} }) });
        assert.deepEqual(same(hurt), same(old), `seed ${seed} fault ${JSON.stringify(fault)}`);
        if (options.hosted) assert.deepEqual(hostedLive, old.live, `seed ${seed} fault session`);
        assert.equal(warnings.length, fault.hit ? 1 : 0, String(warnings));
        assert.ok(!warnings.join().includes('不可外泄'));
        if (fault.hit) faults++;
        decided += old.decisions.length; compressed += old.compression.length;
    }
    assert.equal(reports, total);
    assert.ok(faults > total / 3, `注入样本不足：${faults}`);
    assert.ok(decided > total / 4 && compressed > total / 4, `样本覆盖不足：${[decided, compressed]}`);
});

test('封存段不会等到回复结束，活动尾保持很短', () => {
    const facts = createStreamFacts();
    for (let index = 0; index < 500; index++) facts.push(`第 ${index} 段正文，含 \`行内代码\`。\n\n`);
    assert.ok(facts.segmentCount >= 499);
    assert.ok(facts.tail.length < 40);
});

// ── 用扫描量而不是耗时判断复杂度，不受机器负载影响 ──────────────────────
const long = (name, build) => test(`扫描量随长度线性增长：${name}`, () => {
    const cost = size => {
        const facts = createStreamFacts();
        for (const event of build(size)) facts.push(event);
        facts.finish({ kind: 'completed' });
        assert.equal(facts.textBoundary, findToolReturnBoundary(facts.text));
        return facts.scannedChars / facts.length;
    };
    const small = cost(20_000), large = cost(200_000);
    assert.ok(large < 40 && large < small * 1.5 + 1, `每字符扫描次数 ${small.toFixed(1)} → ${large.toFixed(1)}`);
});
const chop = (text, size = 12) => Array.from({ length: Math.ceil(text.length / size) }, (_, index) => text.slice(index * size, (index + 1) * size));
const repeat = (line, size) => line.repeat(Math.ceil(size / line.length));
long('正文', size => chop(repeat('这是一行普通正文，带 `代码` 和标点。\n', size)));
long('代码块', size => chop(`\`\`\`js\n${repeat('const a = { b: `x${1}` };\n\n', size)}\`\`\`\n完`));
long('大文件写入请求', size => chop(`${START}\ntool_name:「始」File「末」,\ncontent:「始ESCAPE」${repeat('const a = { b: [1] };\n\n', size)}「末ESCAPE」\n${END}\n`));
long('批次大回执', size => chop(`前文\n${batch('9', `\n${repeat('{"k":"值"} ]] <b>\n', size)}`)}\n后文\n`));
long('旧式大回执', size => chop(`${RESULT}\n${repeat('{"k":"值"} ]] <b>\n', size)}${RESULT_END}\n后文\n`));
long('没有换行的正文', size => chop(repeat('没有换行的正文，', size)));
long('请求结束符后同一行的长正文', size => chop(`${START}\ntool_name:「始」A「末」\n${END}${repeat('没有换行的正文', size)}`));
long('字段漏写结束符的请求之后的长正文', size => chop(`${START}\ntool_name:「始」A\n${END}\n${repeat('正文带 `代码` 说明。\n', size)}`));
long('FC 与大回执交替', size => Array.from({ length: 10 }, (_, index) => [
    ...chop('正文说明。\n'), delta({ tool_calls: [{ index: 0, id: `c${index}`, type: 'function', function: { name: 'vcptools', arguments: '{"tool_name":"A"}' } }] }, { finish_reason: 'tool_calls' }),
    ...chop(role(batch(`b${index}`, repeat('回执数据 {"a":1}\n', size / 10)))).map(content => delta({ content })),
]).flat());

// 正文里有没配对的反引号，又提到请求标记，后面跟着带反引号的长内容。
const RECEIPT = role(batch('r', 'ok'));
const HEADS = { 标记前的单反引号: `注意 \` 号\n写法 \`${START}\`\n`, 标记后的单反引号: `写法 \`${START}\` 注意 \` 号\n`, 双反引号: `注意 \`\` 号\n写法 \`${START}\`\n`,
    写请求: `用 \` 号\n${START}\ntool_name:「始」F「末」,\ncontent:「始ESCAPE」`, 颜文字: `(\`・ω・´) ${START}${END} ` };
const ROWS = { 列表: '- 项 `a` 说明\n', 表格: '| `a` | 说明 |\n', 代码: 'const a = `x${1}`;\n', 单行: '项 `a` 说明；' };
for (const [head, prefix] of Object.entries(HEADS)) {
    test(`扫描量随长度线性增长：同段${head}加标记后的长列表、表格、代码，前面有无回执`, () => {
        for (const [row, line] of Object.entries(ROWS)) for (const before of ['', RECEIPT, `用 \` 号${RECEIPT.trimEnd()}`]) for (const size of [5_000, 40_000]) for (const lazy of [true, false]) {
            const tracker = createToolBoundaryTracker({ lazy });
            const text = before + prefix + repeat(line, size);
            for (const chunk of chop(text)) tracker.append(chunk);
            assert.equal(tracker.boundary, findToolReturnBoundary(text));
            assert.ok(tracker.scannedChars < 6 * text.length, `${row} ${size}：每字符扫描 ${(tracker.scannedChars / text.length).toFixed(1)} 次`);
        }
    });
}

test('扫描量超出上限时，当条回复退回全文扫描，只警告一次，结果不变', context => {
    context.mock.method(performance, 'now', () => 0);
    const warn = context.mock.method(console, 'warn', () => {});
    const line = `写 \`${START}\` 与 \`${END}\`。\n`;
    const chunks = ['注意 ` 号\n', ...Array(1500).fill(line), RECEIPT];
    const tracker = createToolBoundaryTracker({ lazy: true });
    assert.throws(() => chunks.forEach(tracker.append), { name: 'StreamScanBudget' });
    assert.ok(tracker.scannedChars < 45 * chunks.join('').length + 300_000);
    const run = facts => {
        const packets = [];
        const lane = lanes.createDataLane({ id: 'm', operationId: 'op', key: 'k', scope: { itemId: 'a', topicId: 't' }, controller: new AbortController(), since: 1 }, {
            history: [], config: { contextTokenLimit: 1e7 }, enabled: true, context: {}, admission: { queuePreview: () => [] }, send: packet => packets.push(packet), facts,
        });
        for (const content of chunks) lane.write(delta({ content }), content.length);
        return [packets.flatMap(packet => packet.chunks), packets.map(packet => packet.decision).filter(Boolean), lane.finish({ type: 'end' })];
    };
    const old = run(false);
    assert.equal(warn.mock.callCount(), 0);
    assert.deepEqual(run(true), old);
    assert.equal(warn.mock.callCount(), 1);
    assert.match(String(warn.mock.calls[0].arguments[0]), /StreamScanBudget/);
});
