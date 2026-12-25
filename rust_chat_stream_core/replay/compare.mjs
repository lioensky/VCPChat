// 逐包对照：同样的字节和时钟，真实的 chatStreamLane.js（统一事实开启）与 Rust 状态机。
// 用法：node replay/compare.mjs [条数=2000] [种子=1]。先构建：cargo build --release；位置跟随 CARGO_TARGET_DIR。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { executable, frame } from './frames.mjs';
import { random, soup, streamCase } from './cases.mjs';

const root = new URL('../../', import.meta.url);
const require = createRequire(import.meta.url);
const { createFrameReader } = require('../../modules/services/chatStreamCore/client.js');
const { chatResponseError } = require('../../modules/chatRequestError.js');
const { createNativeToolCallStream } = require('../../modules/chat/nativeToolCallStream.js');
const count = Number(process.argv[2] || 2000), seed = Number(process.argv[3] || 1);

/** 只替换计时的通道；其余是真实源码。 */
const lanePath = new URL('modules/services/chatStreamLane.js', root);
const laneSource = `(function(require,module,performance,setTimeout,clearTimeout){${fs.readFileSync(lanePath, 'utf8')}\n})`;
function manualClock() {
    let now = 0, seq = 0;
    const timers = new Map();
    return {
        performance: { now: () => now },
        setTimeout(fn, ms) { timers.set(++seq, { at: now + ms, fn }); return seq; },
        clearTimeout(id) { timers.delete(id); },
        advance(to) {
            for (;;) {
                const [due] = [...timers].filter(([, t]) => t.at <= to).sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
                if (!due) break;
                timers.delete(due[0]);
                now = due[1].at;
                due[1].fn();
            }
            now = to;
        },
    };
}

/** 与 machine.rs 的 plain 相同：只有一段正文或思考的分片可以合并。 */
function plain(chunk) {
    const only = (object, allowed) => Object.entries(object).every(([key, value]) => value === null || allowed(key, value));
    const known = ['choices', 'id', 'object', 'created', 'model', 'system_fingerprint', 'service_tier', 'provider'];
    const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    if (!isObject(chunk) || !Array.isArray(chunk.choices) || chunk.choices.length !== 1 || !only(chunk, key => known.includes(key))) return null;
    const [choice] = chunk.choices;
    if (!isObject(choice) || !only(choice, (key, value) => key === 'delta' || (key === 'index' && value === 0)) || !isObject(choice.delta)) return null;
    let found = null;
    for (const [key, value] of Object.entries(choice.delta)) {
        if (key === 'content' || key === 'reasoning_content') {
            if (value === null || value === '') continue;
            if (typeof value !== 'string' || found) return null;
            found = key === 'content' ? { t: value } : { r: value };
        } else if (value !== null && !(key === 'role' && value === 'assistant')) return null;
    }
    return found;
}

/** JS 一侧：每次发送记一个包，内容按 Rust 的合并规则整理。 */
function runJs({ start, ops }) {
    const clock = manualClock(), packets = [];
    const module = { exports: {} };
    vm.runInThisContext(laneSource)(createRequire(lanePath), module, clock.performance, clock.setTimeout, clock.clearTimeout);
    const { createDataLane, measureLane } = module.exports;
    const task = { id: start.messageId, operationId: 'op', key: 'agent:a/t', since: 1, controller: new AbortController(),
        scope: { itemType: 'agent', itemId: 'a', topicId: 't' }, hosted: true };
    const options = { history: start.history, config: start.config, enabled: start.enabled, context: { agentName: 'x' } };
    const base = measureLane(task, options);
    let first = true, model, notes = {}, writing = null;
    const values = new Map(); // 分片 → 归并结果
    const native = createNativeToolCallStream();
    const lane = createDataLane(task, { ...options, base, facts: true, admission: { queuePreview: () => [] },
        handoff: { setCompression(value) { notes.over = value; } },
        observe: { boundary: (at, more) => { notes.boundary = [at, more]; }, terminal: (kind, payload) => { notes.terminal = { kind, payload }; } },
        send({ chunks }) {
            const items = [];
            for (const chunk of chunks) {
                const merged = values.get(chunk);
                const { item, output } = merged;
                const last = items.at(-1);
                if (item?.t !== undefined && last?.t !== undefined) last.t += item.t;
                else if (item?.r !== undefined && last?.r !== undefined) last.r += item.r;
                else items.push(item ?? (chunk?.error === 'json_parse_error' && merged.bad ? { b: chunk.raw } : { c: chunk, v: output }));
            }
            packets.push({ items, ...notes });
            notes = {};
        } });
    const accept = data => {
        let chunk, bad = false;
        try {
            chunk = JSON.parse(data);
            if (chatResponseError(chunk)) return { error: chunk };
            void chunk.choices;
        } catch { chunk = { raw: data, error: 'json_parse_error' }; bad = true; }
        const key = typeof chunk === 'object' ? chunk : Object(chunk);
        let output = [];
        try { output = Object.hasOwn(chunk ?? {}, 'vcp_fc_preview') ? [] : native.push(chunk); }
        catch { return null; } // JS 丢弃这一片
        const renamed = typeof chunk?.model === 'string' && chunk.model !== model;
        if (renamed) model = chunk.model;
        const candidate = first || bad || renamed ? null : plain(chunk);
        const whole = candidate?.t !== undefined ? output.length === 1 && output[0] === candidate.t : candidate && !output.length;
        values.set(chunk, { item: whole ? candidate : null, output, bad });
        first = false;
        lane.write(chunk, data.length * 3);
        return null;
    };
    const decoder = new TextDecoder();
    let buffer = '', ended = null;
    for (const { at, kind, value } of ops) {
        clock.advance(at);
        if (ended || (kind !== 'bytes' && kind !== 'eof')) continue;
        if (value) buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = kind === 'eof' ? '' : lines.pop();
        for (const line of lines) {
            const data = line.startsWith('data: ') ? line.substring(5).trim() : '';
            if (!data) continue;
            if (data === '[DONE]') { ended = { by: 'done' }; break; }
            const stop = accept(data);
            if (stop) { ended = stop; break; }
        }
        if (!ended && kind === 'eof') ended = { by: 'eof' };
        if (!ended) continue;
        const before = lane.session.snapshot;
        lane.finish({ type: ended.error ? 'error' : 'end', ...(ended.error ? { error: 'x' } : {}) });
        if (ended.error) packets.push({ error: ended.error });
        else {
            const { payload } = notes.terminal;
            const late = lane.session.snapshot.assistantSegments?.slice(before.assistantSegments?.length ?? (before.text ? 1 : 0)).filter(item => item.tool_calls) ?? [];
            packets.push({ end: { by: ended.by, ...(late.length ? { v: late.map(item => ({ vcpHostedToolCalls: item.tool_calls })) } : {}),
                ...(payload.assistantSegments ? { segments: payload.assistantSegments } : { text: payload.fullResponse }) } });
        }
    }
    lane.close();
    return { packets, base };
}

function normalizeRust(packets) {
    const out = [];
    for (const { items, over, boundary, error, end } of packets) {
        const kept = (items ?? []).filter(item => !item.x).map(item => (typeof item === 'string' ? { t: item } : item.c !== undefined ? { c: item.c, v: item.v ?? [] } : item));
        // 相邻同类项只会因中间那片被丢弃而出现
        const merged = [];
        for (const item of kept) {
            const last = merged.at(-1);
            if (item.t !== undefined && last?.t !== undefined) last.t += item.t;
            else if (item.r !== undefined && last?.r !== undefined) last.r += item.r;
            else merged.push(item);
        }
        if (merged.length) out.push({ items: merged, ...(over === undefined ? {} : { over }), ...(boundary ? { boundary } : {}) });
        if (error !== undefined) out.push({ error });
        if (end) out.push({ end });
    }
    return out;
}

async function runRust(args, input, onData) {
    const child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'inherit'] });
    child.stdout.on('data', onData);
    const closed = new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    child.stdin.end(input);
    assert.equal(await closed, 0, 'Rust 进程异常退出');
}

function firstDifference(a = '', b = '') {
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    return `位置 ${i}\n  JS   ${a.slice(Math.max(0, i - 80), i + 240)}\n  Rust ${b.slice(Math.max(0, i - 80), i + 240)}`;
}

async function compareRules() {
    const r = random(seed ^ 0x5eed);
    const { findToolReturnBoundary } = require('../../modules/renderer/toolReturnBoundary.js');
    const { splitLeadingReceipt } = require('../../modules/chat/hostedToolHistory.js');
    const inputs = Array.from({ length: count * 20 }, () => soup(r, 24));
    let boundaries = 0, receipts = 0;
    const expected = inputs.map(text => {
        const boundary = findToolReturnBoundary(text), receipt = splitLeadingReceipt(text)?.raw.length ?? null;
        boundaries += boundary > 0; receipts += receipt !== null;
        return JSON.stringify([boundary, receipt]);
    });
    const output = [];
    await runRust(['probe'], inputs.map(text => JSON.stringify(text) + '\n').join(''), data => output.push(data));
    const actual = Buffer.concat(output).toString().split('\n').slice(0, -1);
    assert.equal(actual.length, expected.length);
    const bad = expected.findIndex((line, i) => line !== actual[i]);
    if (bad >= 0) throw new Error(`规则不一致 #${bad}\n输入 ${JSON.stringify(inputs[bad])}\nJS ${expected[bad]}\nRust ${actual[bad]}`);
    console.log(`规则：${inputs.length} 例一致（有工具返回边界 ${boundaries}，有完整前置回执 ${receipts}）`);
}

async function compareStreams() {
    const r = random(seed);
    const cases = Array.from({ length: count }, (_, id) => streamCase(r, id));
    const expected = cases.map(runJs);
    // 各流命令随机交错送入，证明流之间互不影响。
    const frames = [], cursors = cases.map(() => 0), open = cases.map((_, id) => id);
    while (open.length) {
        const at = r.int(Math.min(open.length, 50)), id = open[at], { ops } = cases[id], { base } = expected[id];
        if (cursors[id] === 0) frames.push(frame(id + 1, 'start', { limit: base.budget ? base.limit : null, base: base.budget?.total ?? 0 }));
        const op = ops[cursors[id]++];
        if (!op) { open.splice(at, 1); continue; }
        frames.push(frame(id + 1, 'tick', op.at));
        if (op.kind !== 'tick') frames.push(frame(id + 1, op.kind, op.value));
    }
    const actual = cases.map(() => []);
    await runRust(['--replay', '--threads', '4'], Buffer.concat(frames), createFrameReader((id, packet) => {
        if (id === 0) return;
        assert.ok(!packet.fail, `流 ${id - 1}：${packet.fail}`);
        actual[id - 1].push(packet);
    }));
    const stats = {};
    const add = key => { stats[key] = (stats[key] || 0) + 1; };
    let bytes = 0;
    for (const [id, { packets }] of expected.entries()) {
        const mine = packets.map(({ terminal: _terminal, ...packet }) => packet), theirs = normalizeRust(actual[id]);
        for (let i = 0; i < Math.max(mine.length, theirs.length); i++) {
            try { assert.deepStrictEqual(JSON.parse(JSON.stringify(theirs[i] ?? null)), JSON.parse(JSON.stringify(mine[i] ?? null))); }
            catch { throw new Error(`流 ${id} 第 ${i} 个包不同（JS ${mine.length} 个，Rust ${theirs.length} 个），${firstDifference(JSON.stringify(mine[i]), JSON.stringify(theirs[i]))}`); }
            const packet = mine[i];
            bytes += JSON.stringify(packet).length;
            add('packets');
            for (const key of ['over', 'boundary', 'error']) if (packet[key] !== undefined) add(key);
            if (packet.end) add(`end:${packet.end.by}`);
            for (const s of packet.end?.segments ?? []) for (const key of ['tool_calls', 'receipt', 'tool_call_draft']) if (s[key]) add(key);
        }
        for (const packet of actual[id]) for (const key of ['state', 'clean']) if (packet[key]) add(key);
    }
    console.log(`流：${count} 条、${frames.length} 帧、${bytes} 字符输出逐包一致`, stats);
}

await compareRules();
await compareStreams();
