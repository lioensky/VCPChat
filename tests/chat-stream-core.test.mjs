// Rust 流式数据面：真实二进制、真实通道，只替换网络。逐包语义对照在 rust_chat_stream_core/replay/compare.mjs。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import test, { after } from 'node:test';
import { createRequire } from 'node:module';
import { random, streamCase } from '../rust_chat_stream_core/replay/cases.mjs';
import { fixture, sse, text, RECEIPT, waitFor } from './helpers/chat-stream-host-fixture.mjs';

const require = createRequire(import.meta.url);
const { createStreamCoreClient, resolveBinary, PROTOCOL, WINDOW_BYTES } = require('../modules/services/chatStreamCore/client.js');
const { createCoreLane } = require('../modules/services/chatStreamCore/lane.js');
const { createCoreShadow, createDigest } = require('../modules/services/chatStreamCore/shadow.js');
const { createDataLane, measureLane } = require('../modules/services/chatStreamLane.js');
const { chatResponseError } = require('../modules/chatRequestError.js');
const streamCore = require('../modules/services/chatStreamCore/index.js');

// 数据面的进程和计时器不拖住退出；测试里没有窗口撑着，要自己留住事件循环。
const keepLoop = setInterval(() => {}, 1000);
after(() => clearInterval(keepLoop));

const quiet = () => { const warnings = []; return { warnings, warn: message => warnings.push(message), info() {} }; };
const available = fs.existsSync(resolveBinary());
const needsBinary = { skip: available ? false : '当前平台没有随仓库提供的二进制' };
async function ready(client) { client.ensure(); await waitFor(() => client.ready, '数据面没有就绪'); }
/** 用一段脚本冒充数据面进程。 */
const impostor = (script, options) => createStreamCoreClient({ binaryPath: process.execPath, args: ['-e', script], ...options });
const HELLO = protocol => `const j=Buffer.from('{"protocol":${protocol}}'),h=Buffer.alloc(8);h.writeUInt32LE(j.length+4,0);process.stdout.write(Buffer.concat([h,j]));process.stdin.resume();process.stdin.on('end',()=>process.exit());`;
/** 进程本身有回应，但不处理任何一条流。 */
const DEAF = `${HELLO(PROTOCOL)}setInterval(()=>{const j=Buffer.from('{"alive":true}'),h=Buffer.alloc(8);h.writeUInt32LE(j.length+4,0);process.stdout.write(Buffer.concat([h,j]));},10);`;
const PLAIN = { messageId: 'm', history: [], config: {}, enabled: false };

/** 一条通道及它对外的全部效果。queued 时每个安全点都会形成决定。 */
function laneFixture(start, create, { queued = true } = {}) {
    const sent = [], events = [], over = [];
    const task = { id: start.messageId, operationId: 'op', key: 'agent:a/t', since: 1, controller: new AbortController(),
        scope: { itemType: 'agent', itemId: 'a', topicId: 't' }, hosted: true };
    const lane = create(task, { history: start.history, config: start.config, enabled: start.enabled, context: { agentName: '甲' }, facts: true,
        admission: { queuePreview: () => (queued ? [{ scope: task.scope, state: 'queued' }] : []) },
        handoff: { setCompression: value => over.push(value) }, onDecision: () => false, send: packet => sent.push(packet) });
    lane.session.subscribe(event => events.push(event));
    let usage, model = null, terminal = null, failure = null;
    const accept = (chunk, size) => {
        const error = chatResponseError(chunk);
        if (error) throw error;
        void chunk.choices;
        if (typeof chunk.model === 'string') model = chunk.model; // 调用轨迹的记法
        usage ??= chunk.usage || undefined;
        lane.write(chunk, size);
    };
    const bad = raw => lane.write({ raw, error: 'json_parse_error' }, raw.length * 3);
    const handlers = {
        onRead() {}, onBad: bad, onEnd() { terminal = lane.finish({ type: 'end', usage }); },
        onChunk(chunk) { try { accept(chunk); } catch (e) { if (e.isChatResponseError) throw e; } },
        onLine(line) {
            const data = line.startsWith('data: ') ? line.substring(5).trim() : '';
            if (!data) return false;
            if (data === '[DONE]') { handlers.onEnd(); return true; }
            try { accept(JSON.parse(data), data.length * 3); } catch (e) { if (e.isChatResponseError) throw e; bad(data); }
            return false;
        },
    };
    const digest = () => { const value = createDigest(); for (const packet of sent) packet.chunks.forEach(chunk => value.push(chunk)); return value.value(); };
    return { lane, handlers, sent, over, events, digest, model: () => model,
        failed(error) { failure = error; terminal = lane.finish({ type: 'error', error: error.message }); },
        stop() { terminal = lane.finish({ type: 'end', cancelled: true }); },
        result: () => JSON.parse(JSON.stringify({ message: terminal?.terminalMessage ?? null, failure: failure?.message ?? null, snapshot: { ...lane.session.snapshot, chunkCount: null }, // 片数因合并而不同
            text: events.filter(e => e.type === 'chunk').map(e => e.text).join('') })),
        decisions: () => sent.filter(packet => packet.decision).map(({ decision }) => [decision.boundary, decision.needsCompression, decision.hasPending]) };
}
/** 两边各跑一遍并比对。JS 若在停止前已有结局，就等 Rust 走到同一结局，不比谁先谁后。 */
async function check(item, core, label, crash) {
    const expected = runJs(item.start, item.chunks, item.ending);
    const ending = item.ending === 'close' && !expected.stopped ? 'eof' : item.ending;
    const actual = await runCore(item.start, item.chunks, ending, core, crash);
    assertSame(actual, expected, `#${item.id ?? 0} ${ending} ${label}`, ending);
    return actual;
}
/** 与 chatHandlers 的 JS 循环相同的读法，作对照基准。 */
function runJs(start, chunks, ending) {
    const f = laneFixture(start, createDataLane), decoder = new TextDecoder();
    let buffer = '';
    try {
        for (let i = 0; i <= chunks.length; i++) {
            const done = i === chunks.length;
            if (done && ending === 'close') { f.stop(); f.stopped = true; break; }
            if (done && ending === 'break') throw new Error('连接中断');
            if (!done) buffer += decoder.decode(chunks[i], { stream: true });
            const lines = buffer.split('\n');
            buffer = done ? '' : lines.pop();
            if (lines.some(f.handlers.onLine)) break;
            if (done) f.handlers.onEnd();
        }
    } catch (error) { f.failed(error); }
    return f;
}
async function runCore(start, chunks, ending, core, { at = -1, action } = {}) {
    const f = laneFixture(start, (task, options) => createCoreLane(task, options, core));
    let index = 0, stopped;
    const reachedEnd = new Promise(resolve => { stopped = resolve; });
    const reader = { async read() {
        const i = index++;
        if (i === at) await action();
        if (i % 7 === 0) await new Promise(resolve => setImmediate(resolve));
        if (i < chunks.length) return { done: false, value: chunks[i] };
        if (ending === 'break') throw new Error('连接中断');
        if (ending === 'close') { stopped(); return new Promise(() => {}); }
        return { done: true };
    } };
    const pumped = f.lane.pump({ reader, ...f.handlers }).catch(f.failed);
    await Promise.race([pumped, reachedEnd.then(() => { if (!f.result().message) f.stop(); })]);
    return f;
}
function assertSame(actual, expected, label, ending) {
    assert.deepEqual(actual.result(), expected.result(), label);
    if (ending === 'close') return; // 停止时未发送的尾部只进终稿
    assert.deepEqual(actual.digest(), expected.digest(), `${label}：发送内容`);
    assert.equal(actual.model(), expected.model(), `${label}：模型名`);
    assert.deepEqual(actual.decisions(), expected.decisions(), `${label}：安全点`);
}
function* cases(seed, count) {
    const r = random(seed);
    for (let id = 0; id < count; id++) {
        const { start, ops } = streamCase(r, id);
        yield { id, r, start, chunks: ops.filter(op => op.kind === 'bytes').map(op => op.value), ending: r.chance(0.15) ? 'break' : ops.at(-1).kind };
    }
}

test('随机切片：完成、断流、停止与上游错误，效果与 JS 相同', needsBinary, async () => {
    const client = createStreamCoreClient({ logger: quiet() });
    await ready(client);
    try {
        for (const item of cases(11, 400)) await check(item, client, '');
        assert.equal(client.active, 0);
    } finally { client.forceStop(); }
});

test('任意时刻杀掉进程：用已收到的字节接续，不丢字、不重复、不重新读取', needsBinary, async () => {
    const logger = quiet();
    let killed = 0;
    for (const item of cases(23, 250)) {
        const { r, chunks } = item;
        const client = createStreamCoreClient({ logger });
        await ready(client);
        const at = r.int(chunks.length + 1), pause = r.chance(0.5);
        try {
            await check(item, client, `第 ${at} 片时崩溃`, { at, action: async () => {
                process.kill(client.pid);
                killed++;
                if (pause) await waitFor(() => !client.ready); // 一半在发现崩溃之前就继续收数据
            } });
        } finally { client.forceStop(); }
    }
    assert.ok(killed > 200);
    assert.ok(logger.warnings.every(message => !message.includes('data:')));
});

test('多条回复同时进行时崩溃，各自接续；重启前的新回复走 JS，之后恢复', needsBinary, async () => {
    const logger = quiet(), client = createStreamCoreClient({ logger, restartDelays: [50] });
    await ready(client);
    try {
        const all = [...cases(31, 20)].filter(item => item.ending === 'eof');
        let waiting = 0, resume;
        const gate = new Promise(resolve => { resume = resolve; });
        const runs = all.map(({ start, chunks, ending }) => runCore(start, chunks, ending, client, {
            at: chunks.length >> 1, action: () => { waiting++; return gate; } }));
        await waitFor(() => waiting === all.length);
        process.kill(client.pid);
        await waitFor(() => !client.ready);
        assert.equal(client.open({}, {}), null);
        resume();
        for (const [i, run] of runs.entries()) assertSame(await run, runJs(all[i].start, all[i].chunks, 'eof'), `#${all[i].id}`);
        await waitFor(() => { client.ensure(); return client.ready; });
        const { start, chunks } = all[0];
        const f = await runCore(start, chunks, 'eof', client);
        assert.equal(f.lane.engine, 'rust');
    } finally { client.forceStop(); }
});

test('进程不回应时按超时接续', async () => {
    const logger = quiet(), client = impostor(HELLO(PROTOCOL), { logger, watchMs: 30, strikes: 3 });
    await ready(client);
    try {
        for (const item of cases(41, 3)) await check({ ...item, ending: 'eof' }, client, '超时');
        assert.ok(logger.warnings.some(message => message.includes('没有响应')));
    } finally { client.forceStop(); }
});

test('单条回复没有进展而进程有回应：只放弃这一条，进程照常使用', async () => {
    const logger = quiet(), client = impostor(DEAF, { logger, watchMs: 30, strikes: 3 });
    await ready(client);
    const { pid } = client;
    try {
        for (const item of cases(43, 3)) await check({ ...item, ending: 'eof' }, client, '单条超时');
        assert.equal(client.pid, pid);
        assert.ok(client.ready);
        assert.ok(logger.warnings.length > 0 && logger.warnings.every(message => message.includes('没有进展')), logger.warnings.join('\n'));
    } finally { client.forceStop(); }
});

test('一条回复的重计算占满计算池时，进程照常回应，其他回复仍由 Rust 处理', needsBinary, async () => {
    // 未配对的反引号夹着许多请求，每份回执都要重扫全文，合计要算很多秒。
    const request = '` <<<[TOOL_REQUEST]>>>\na:「始」x「末」\n<<<[END_TOOL_REQUEST]>>>\n', receipt = '\n[[VCP调用结果信息汇总:\nok\nVCP调用结果结束]]\n';
    const heavy = [sse(text(request.repeat(2000))), Buffer.concat(Array.from({ length: 200 }, () => Buffer.from(sse(text(receipt)))))];
    const logger = quiet(), client = createStreamCoreClient({ logger, watchMs: 500, strikes: 4 });
    await ready(client);
    const { pid } = client;
    try {
        const bad = Array.from({ length: 3 }, () => {
            const f = laneFixture(PLAIN, (task, options) => createCoreLane(task, options, client));
            let at = 0;
            f.lane.pump({ ...f.handlers, reader: { read: async () => (at < heavy.length ? { done: false, value: heavy[at++] } : new Promise(() => {})) } });
            return f;
        });
        const words = Array.from({ length: 100 }, () => sse(text('健康')));
        const good = await runCore(PLAIN, words, 'eof', client, { at: 50, action: () => new Promise(resolve => setTimeout(resolve, 3500)) });
        assert.equal(good.lane.engine, 'rust');
        assert.equal(good.result().message.content, '健康'.repeat(100));
        assert.equal(client.pid, pid);
        assert.ok(!logger.warnings.some(message => message.includes('没有响应')), logger.warnings.join('\n'));
        for (const f of bad) f.lane.close();
        // 放弃之后不再占用计算池：新的长回复很快做完。
        const began = performance.now();
        const next = await runCore(PLAIN, [sse(text('长'.repeat(50_000) + receipt)), sse('[DONE]')], 'eof', client);
        assert.equal(next.lane.engine, 'rust');
        assert.ok(performance.now() - began < 10_000);
    } finally { client.forceStop(); }
});

test('工具参数嵌套很深时由 JS 接续，不丢调用', needsBinary, async () => {
    const logger = quiet(), client = createStreamCoreClient({ logger });
    await ready(client);
    try {
        const deep = depth => '{"a":'.repeat(depth) + '1' + '}'.repeat(depth);
        const calls = depth => sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'x', type: 'function', function: { name: 'n', arguments: deep(depth) } }] } }] });
        const over = sse({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
        for (const [depth, engine] of [[900, 'rust'], [1100, 'js'], [5000, 'js']]) {
            // 分别由结束标记、后续正文和流的结尾触发定稿
            for (const chunks of [[calls(depth), over, sse(text('后文')), sse('[DONE]')], [calls(depth), sse(text('后文')), sse('[DONE]')], [calls(depth), sse('[DONE]')], [calls(depth)]]) {
                const actual = await runCore(PLAIN, chunks, 'eof', client), expected = runJs(PLAIN, chunks, 'eof');
                assertSame(actual, expected, `${depth} 层`);
                assert.equal(actual.result().message.assistantSegments.filter(segment => segment.tool_calls).length, 1);
                assert.equal(actual.lane.engine, engine);
            }
        }
    } finally { client.forceStop(); }
});

test('中途换了模型名时，调用轨迹看到的最后模型名与 JS 相同', needsBinary, async () => {
    const client = createStreamCoreClient({ logger: quiet() });
    await ready(client);
    try {
        const named = (value, model) => ({ ...text(value), ...(model === undefined ? {} : { model }) });
        for (const models of [['a', 'a', 'b', 'b'], ['a', 'b', 'a', undefined], [undefined, undefined, 'a', undefined], ['a', '', null, 5]]) {
            const chunks = [Buffer.concat(models.map(model => Buffer.from(sse(named('字', model))))), sse('[DONE]')];
            const actual = await runCore(PLAIN, chunks, 'eof', client);
            assertSame(actual, runJs(PLAIN, chunks, 'eof'), String(models));
            assert.equal(actual.lane.engine, 'rust');
        }
    } finally { client.forceStop(); }
});

/** 一条单行很长的回复；hold 在第 at 片之前停住。 */
function longLine(client, size, { at = -1, hold } = {}) {
    const line = Buffer.from(sse(text('x'.repeat(size)))), chunks = [];
    for (let i = 0; i < line.length; i += 65536) chunks.push(line.subarray(i, i + 65536));
    return runCore(PLAIN, [...chunks, sse('[DONE]')], 'eof', client, { at, action: () => hold });
}
test('所有回复合计的在途内容有上限，到上限后轮流读取，全部完成', needsBinary, async () => {
    const logger = quiet(), totalBytes = 2 * 1024 * 1024, client = createStreamCoreClient({ logger, totalBytes });
    await ready(client);
    let peak = 0;
    const timer = setInterval(() => { peak = Math.max(peak, client.unsent); }, 1);
    try {
        const count = 20, size = 1024 * 1024;
        const runs = await Promise.all(Array.from({ length: count }, () => longLine(client, size)));
        for (const f of runs) {
            assert.equal(f.lane.engine, 'rust');
            assert.equal(f.result().message.content.length, size);
        }
        // 每条至多一个窗口不受限，另有一条可以超出；同一轮里被放行的各多读一片。
        assert.ok(peak > totalBytes && peak <= totalBytes + count * (WINDOW_BYTES + 65536) + size, `峰值 ${peak}`);
        assert.equal(client.unsent, 0);
        assert.deepEqual(logger.warnings, []);
    } finally { clearInterval(timer); client.forceStop(); }
});

test('合计到上限时，轮到的那条断了数据也不会挡住其他回复；短回复不受影响', needsBinary, async () => {
    const client = createStreamCoreClient({ logger: quiet(), totalBytes: 512 * 1024 });
    await ready(client);
    try {
        let release;
        const hold = new Promise(resolve => { release = resolve; });
        const stuck = longLine(client, 1024 * 1024, { at: 12, hold });
        await waitFor(() => client.unsent >= 12 * 65536);
        const others = [longLine(client, 1024 * 1024), longLine(client, 1024 * 1024)];
        const short = await runCore(PLAIN, [sse(text('短')), sse('[DONE]')], 'eof', client);
        assert.equal(short.result().message.content, '短');
        for (const f of await Promise.all(others)) assert.equal(f.result().message.content.length, 1024 * 1024);
        release();
        assert.equal((await stuck).result().message.content.length, 1024 * 1024);
        assert.equal(client.unsent, 0);
    } finally { client.forceStop(); }
});

test('随附的二进制由当前源码构建', needsBinary, async () => {
    const { sourceFingerprint } = require('../rust_chat_stream_core/build-runtime.js');
    const proc = spawn(resolveBinary(), [], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    proc.stdout.on('data', data => { out += data.toString('latin1'); });
    await waitFor(() => out.includes('}'), '没有握手');
    proc.stdin.end();
    const hello = JSON.parse(out.slice(8));
    assert.equal(hello.source, sourceFingerprint(), '改了 rust_chat_stream_core 后请运行 npm run build:stream-core');
    assert.equal(hello.protocol, PROTOCOL);
});

test('二进制缺失、版本不符、反复起不来：只警告一次，回复走 JS', async () => {
    const chunks = [sse(text('甲')), sse('[DONE]')], start = { messageId: 'm', history: [], config: {}, enabled: false };
    for (const [make, reason] of [
        [logger => createStreamCoreClient({ logger, binaryPath: 'Z:/不存在/chat_stream_core' }), '没有适用于'],
        [logger => impostor(HELLO(99), { logger }), '版本不符'],
        [logger => impostor('process.exit(3)', { logger, restartDelays: [0] }), '连续失败'],
    ]) {
        const logger = quiet(), client = make(logger);
        await waitFor(() => { client.ensure(); return client.disabled; });
        client.ensure();
        assert.equal(client.pid, null);
        assert.equal(logger.warnings.filter(message => message.includes(reason)).length, 1);
        const f = await runCore(start, chunks, 'eof', client);
        assert.equal(f.lane.engine, 'js');
        assertSame(f, runJs(start, chunks, 'eof'), reason);
    }
});

test('窗口离开后不再送出任何内容', needsBinary, async () => {
    const client = createStreamCoreClient({ logger: quiet() });
    await ready(client);
    try {
        const start = { messageId: 'm', history: [], config: {}, enabled: false };
        const sent = [];
        let abort;
        const f = laneFixture(start, (task, options) => {
            abort = () => task.controller.abort();
            return createCoreLane(task, { ...options, send: packet => sent.push(packet) }, client);
        });
        let fail, count = 0;
        const done = f.lane.pump({ ...f.handlers, reader: { read: () => (count++ ? new Promise((_, reject) => { fail = reject; }) : Promise.resolve({ value: sse(text('甲')), done: false })) } });
        await waitFor(() => sent.length === 1);
        abort();
        assert.equal(client.active, 0);
        fail(new Error('closed'));
        await assert.rejects(done, /closed/);
        assert.equal(sent.length, 1);
    } finally { client.forceStop(); }
});

test('处理不过来时暂停读取网络，恢复后内容完整', async () => {
    // 冒充的进程握手后不读输入，也不回应。
    const client = impostor(HELLO(PROTOCOL), { logger: quiet(), watchMs: 100, strikes: 6 });
    await ready(client);
    try {
        const chunk = sse(text('字'.repeat(5000))), total = 400;
        const start = { messageId: 'm', history: [], config: {}, enabled: false };
        const f = laneFixture(start, (task, options) => createCoreLane(task, options, client));
        let reads = 0;
        const done = f.lane.pump({ ...f.handlers, reader: { read: async () => (reads++ < total ? { done: false, value: chunk } : { done: true }) } });
        await new Promise(resolve => setTimeout(resolve, 200));
        assert.ok(reads * chunk.length <= WINDOW_BYTES + 2 * chunk.length, `已读 ${reads} 片`);
        await done; // 超时后由 JS 接续
        assert.equal(f.result().message.content.length, total * 5000);
    } finally { client.forceStop(); }
});

test('影子：一致时不报差异，有差异时只报字段名', needsBinary, async () => {
    const client = createStreamCoreClient({ logger: quiet() }), reports = [];
    await ready(client);
    const run = async (start, chunks, ending, tamper = value => value) => {
        const count = reports.length;
        let shadow;
        const f = laneFixture(start, (task, options) => {
            const base = measureLane(task, options);
            shadow = createCoreShadow({ core: client, base, operationId: 'op', report: value => reports.push(value), waitMs: 300 });
            return createDataLane(task, { ...options, base, observe: shadow.observe });
        });
        const decoder = new TextDecoder();
        const write = f.lane.write;
        f.lane.write = (chunk, size) => { write(chunk, size); shadow.chunk(chunk); };
        let buffer = '';
        try {
            for (let i = 0; i <= chunks.length; i++) {
                const done = i === chunks.length;
                if (done && ending === 'break') throw new Error('连接中断');
                if (done && ending === 'close') { f.stop(); break; }
                if (done) shadow.end(); else { shadow.bytes(tamper(chunks[i])); buffer += decoder.decode(chunks[i], { stream: true }); }
                const lines = buffer.split('\n');
                buffer = done ? '' : lines.pop();
                if (lines.some(f.handlers.onLine)) break;
                if (done) f.handlers.onEnd();
                if (i % 5 === 0) await new Promise(resolve => setImmediate(resolve));
            }
        } catch (error) { f.failed(error); }
        await waitFor(() => reports.length > count, '没有影子报告');
        return reports.at(-1);
    };
    try {
        for (const { id, start, chunks, ending } of cases(53, 150)) {
            const report = await run(start, chunks, ending);
            assert.deepEqual(report.diffs, [], `#${id}：${JSON.stringify(report)}`);
        }
        assert.ok(reports.filter(report => !report.skipped).length > 80);
        const secret = '机密正文', start = { messageId: 'm', history: [], config: {}, enabled: false };
        const report = await run(start, [sse(text(secret)), sse('[DONE]')], 'eof',
            value => Buffer.from(Buffer.from(value).toString().replace('机密', '别的')));
        assert.deepEqual(report.diffs, ['content', 'chunks.text'], JSON.stringify(report));
        assert.ok(!JSON.stringify(report).includes('正文'));
    } finally { client.forceStop(); }
});

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
test('应用退出、被强制结束或正常停止后，数据面进程不残留', needsBinary, async () => {
    // 另起一个进程当作应用，里面有一条回复正在处理。
    const script = `const c=require(${JSON.stringify(require.resolve('../modules/services/chatStreamCore/client.js'))}).createStreamCoreClient({logger:{warn(){}}});
        c.ensure();setInterval(()=>{if(!c.ready||globalThis.s)return;
        const s=globalThis.s=c.open({limit:null,base:0},{onPacket(){process.stdout.write(c.pid+'\\n');},onFail(){}});s.bytes(Buffer.from('data: "x"\\n\\n'));},5);
        process.stdin.on('data',how=>String(how)==='exit'?process.exit():c.stop().then(()=>process.stdout.write('stopped')));`;
    for (const how of ['exit', 'kill', 'stop']) {
        const app = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'inherit'] });
        let out = '';
        app.stdout.on('data', data => { out += data; });
        try {
            await waitFor(() => /^\d+\n/.test(out), '没有启动');
            const pid = Number.parseInt(out, 10);
            assert.ok(alive(pid));
            if (how === 'kill') app.kill('SIGKILL'); else app.stdin.write(how);
            await waitFor(() => !alive(pid), `${how} 后仍在运行`);
            if (how === 'stop') assert.equal(app.exitCode, null, '不是因为应用自己退出');
        } finally { app.kill('SIGKILL'); }
    }
});

test('开关：没有写入或写错时用 Rust，写 js 或 false 退回，下一条消息起生效', async () => {
    const { resolveMode } = streamCore;
    for (const settings of [undefined, null, {}, { chatStreamCore: true }, { chatStreamCore: 'RUST' }]) assert.equal(resolveMode(settings), 'rust');
    for (const mode of streamCore.MODES) assert.equal(resolveMode({ chatStreamCore: mode }), mode);
    assert.equal(resolveMode({ chatStreamCore: false }), 'js');
    const core = streamCore.streamCore(), f = await fixture();
    const file = `${f.root}/settings.json`;
    try {
        for (const [written, used] of [[undefined, 1], ['js', 0], [undefined, 1], [false, 0]]) {
            fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), chatStreamCore: written }));
            const before = core.opened;
            f.network.stream = null;
            const run = await f.send();
            await run.result;
            f.network.stream.enqueue(sse(text('答')));
            f.network.stream.enqueue(sse('[DONE]'));
            await f.consume(f.doc, run);
            assert.equal(core.opened - before, available ? used : 0, `写入 ${written}`);
        }
        assert.deepEqual(f.history().filter(m => m.role === 'assistant').map(m => m.content), ['答', '答', '答', '答']);
    } finally { await f.close(); }
});

test('真实链路：三种开关下窗口所见、历史与准入相同，且只请求一次', async () => {
    const core = streamCore.streamCore();
    if (available) await ready(core);
    const seen = {};
    for (const mode of streamCore.MODES) {
        const f = await fixture({ settings: { chatStreamCore: mode } });
        try {
            const run = await f.send();
            await run.result;
            for (const part of ['前文', RECEIPT.slice(0, 9), RECEIPT.slice(9), '后文']) f.network.stream.enqueue(sse(text(part)));
            await waitFor(() => f.doc.text().endsWith('后文'));
            assert.equal(core.active, available && mode !== 'js' ? 1 : 0);
            f.network.stream.enqueue(sse('[DONE]'));
            const { settled } = await f.consume(f.doc, run);
            assert.equal(settled.success, true);
            const [reply] = f.history().filter(m => m.role === 'assistant');
            seen[mode] = { text: f.doc.text(), content: reply.content, reason: reply.finishReason, calls: f.calls };
            await waitFor(() => core.active === 0);
        } finally { await f.close(); }
    }
    assert.deepEqual(seen.shadow, seen.js);
    assert.deepEqual(seen.rust, seen.js);
    assert.equal(seen.js.content, `前文${RECEIPT}后文`);
});

test('真实链路：崩溃后同一请求继续，停止时保存已收到的全部内容', needsBinary, async () => {
    const core = streamCore.streamCore();
    await waitFor(() => { core.ensure(); return core.ready; });
    const f = await fixture({ settings: { chatStreamCore: 'rust' } });
    try {
        const run = await f.send();
        await run.result;
        f.network.stream.enqueue(sse(text('崩溃前')));
        await waitFor(() => f.doc.text() === '崩溃前');
        const stream = f.network.stream;
        process.kill(core.pid);
        f.network.stream.enqueue(sse(text('崩溃后')));
        await waitFor(() => f.doc.text() === '崩溃前崩溃后');
        assert.equal(f.network.stream, stream);
        const { snapshot } = await f.doc.api.interruptVcpRequest({ messageId: run.id, streamOperationId: run.operationId(), stopSnapshot: true });
        assert.equal(snapshot.terminalMessage.content, '崩溃前崩溃后');
    } finally { await f.close(); streamCore.forceStopStreamCore(); }
});
