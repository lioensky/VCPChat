// Pn：驻留、运行状态共享、外部连接、崩溃恢复。宿主、历史队列、准入都是真实代码，只替换 Electron 与网络。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { fixture, sse, text, scope, waitFor } from './helpers/chat-stream-host-fixture.mjs';
import { createStreamSession } from '../modules/chat/streamSession.js';
import { run as cli } from '../scripts/vchat-runtime.mjs';
const require = createRequire(import.meta.url);
const { createStreamRuntime, readRuntimeSettings } = require('../modules/services/streamRuntime');
const { createStreamRuntimeHost } = require('../modules/services/streamRuntime/host');
const { createAccessServer } = require('../modules/services/streamRuntime/accessServer');
const { createResidency } = require('../modules/services/streamRuntime/residency');
const { createRunJournal } = require('../modules/services/streamRuntime/journal');
const { createStreamSubscriptions } = require('../modules/services/streamSubscriptions');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
const { createPartialReplies } = require('../modules/services/streamRuntime/partialReplies');
const { createGroupStreamHost } = require('../Groupmodules/groupStreamHost');
const quitReplies = require('../modules/services/quitReplies');
const { createHostHooks } = require('../modules/hostHooks');
const { createStateSubscriptions } = require('../modules/ipc/stateSubscriptions');

const quiet = { log() {}, warn() {}, error() {} };
const ALL = { resident: true, monitor: true, recovery: true, monitorTail: false, remote: true, port: 0 };
const WINDOW = { hide() {} };
const temp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vchat-runtime-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })); return dir; };

async function hosted(t, { settings = {}, confirm = async () => true, timing = {}, chat = {} } = {}) {
    let runtime;
    const asked = [];
    const f = await fixture({ settings: chat, runtime: ({ root, userData, stopReply }) => (runtime = createStreamRuntime({
        settings: { ...ALL, ...settings }, dir: path.join(root, 'stream-runtime'), pendingDir: `${userData}.pending`, logger: quiet, timing, stopReply,
        confirm: request => { asked.push(request); return confirm(request); } })) });
    t.after(async () => { await runtime.dispose(); await f.close(); });
    const begin = async question => {
        f.network.stream = null;
        const run = await f.send(question);
        await waitFor(() => f.network.stream);
        await run.result;
        const { stream } = f.network;
        return Object.assign(run, { stream, say: value => stream.enqueue(sse(text(value))), done: () => { stream.enqueue(sse('[DONE]')); stream.close(); } });
    };
    return { f, runtime, asked, begin, pendingDir: `${path.join(f.root, 'UserData')}.pending`, dir: path.join(f.root, 'stream-runtime') };
}

const request = (port, method, route, { token, body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const call = http.request({ host: '127.0.0.1', port, method, path: route, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } }, async response => {
        const parts = [];
        try { for await (const part of response) parts.push(part); } catch (error) { reject(error); return; }
        resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(parts).toString('utf8')) });
    });
    call.on('error', reject);
    call.end(typeof body === 'string' ? body : body && JSON.stringify(body));
});
const watch = (port, token, query = '') => new Promise((resolve, reject) => {
    const call = http.request({ host: '127.0.0.1', port, path: `/v1/events${query}`, headers: { authorization: `Bearer ${token}` } }, response => {
        const seen = { status: response.statusCode, events: [], closed: false, response };
        let buffer = '';
        response.setEncoding('utf8');
        response.on('data', chunk => {
            const parts = (buffer += chunk).split('\n\n');
            buffer = parts.pop();
            for (const part of parts) { const [, type, data] = /^event: (\w+)\ndata: (.*)$/.exec(part) ?? []; if (type) seen.events.push({ type, ...JSON.parse(data) }); }
        });
        response.on('error', () => {});
        response.on('close', () => { seen.closed = true; });
        resolve(seen);
    });
    call.on('error', reject);
    call.end();
});
const authorize = async (port, body) => (await request(port, 'POST', '/v1/grants', { body: { name: '测试', ...body } })).body.token;

test('没写设置就打开驻留、应用内状态和恢复；对外连接和正文尾部只有写 true 才开', t => {
    const file = path.join(temp(t), 'settings.json');
    const defaults = { resident: true, monitor: true, recovery: true, monitorTail: false, remote: false, port: 0 };
    assert.deepEqual(readRuntimeSettings(file), defaults);
    fs.writeFileSync(file, JSON.stringify({ streamRuntime: {} }));
    assert.deepEqual(readRuntimeSettings(file), defaults);
    fs.writeFileSync(file, JSON.stringify({ streamRuntime: { resident: false, monitor: false, recovery: false, remote: 'yes', monitorTail: 1, port: 80 } }));
    const off = { resident: false, monitor: false, recovery: false, monitorTail: false, remote: false, port: 0 };
    assert.deepEqual(readRuntimeSettings(file), off);
    fs.writeFileSync(file, '{"streamRuntime":false}');
    assert.deepEqual(readRuntimeSettings(file), off, '整个设为 false 就是全部关闭');
    fs.writeFileSync(file, '\ufeff{"streamRuntime":{"resident":false}}');
    assert.deepEqual(readRuntimeSettings(file), { ...defaults, resident: false }, '记事本存出来的带 BOM');
});

test('状态随生成变化，存上后消失；不含正文；临时会话有标记且不进日志', async t => {
    const { f, runtime, begin, dir } = await hosted(t, { chat: { voiceStreamHost: true } });
    const run = await begin();
    run.say('机密正文');
    await waitFor(() => f.doc.text() === '机密正文');
    const [row] = runtime.snapshot().runs;
    assert.deepEqual([row.messageId, row.itemId, row.topicId, row.name, row.state, row.temporary], [run.id, scope.itemId, scope.topicId, '甲', 'generating', false]);
    assert.equal(JSON.stringify(runtime.snapshot()).includes('机密'), false);
    assert.equal(runtime.snapshot({ level: 2 }).runs[0].tail, '机密正文');
    f.control.failWrites = 1;
    run.done();
    await waitFor(() => runtime.snapshot().runs[0]?.state === 'unsaved');
    assert.equal((await f.consume(f.doc, run)).saved.success, true);
    assert.deepEqual(runtime.snapshot().runs, []);

    const voice = f.auxiliary();
    f.network.stream = null;
    void f.request(voice, `voicechat_${scope.itemId}`, 'voice-1');
    await waitFor(() => runtime.snapshot().runs[0]?.temporary);
    f.network.stream.enqueue(sse(text('语音正文')));
    await waitFor(() => voice.text() === '语音正文');
    assert.equal(runtime.snapshot({ level: 2 }).runs[0].tail, undefined);
    f.network.stream.enqueue(sse('[DONE]'));
    f.network.stream.close();
    await waitFor(() => !runtime.snapshot().runs.length);
    await runtime.dispose();
    const log = fs.readFileSync(path.join(dir, 'runs.jsonl'), 'utf8');
    assert.equal(/正文|voice-1/.test(log), false);
    assert.equal(log.includes(run.id), true);
});

test('关掉所有窗口后做完、写一次，然后按退出策略退出', async t => {
    const { f, begin, runtime } = await hosted(t);
    let quits = 0, visible = true;
    const residency = createResidency({ generating: () => runtime.snapshot().runs.length > 0, busy: () => f.busy(), visible: () => ({ main: visible, other: false }), quit: () => { quits++; }, checkMs: 5, graceMs: 40, limitMs: 60000 });
    t.after(() => residency.dispose());
    assert.equal(residency.hold(WINDOW), false, '没有任务时照常退出');
    const run = await begin();
    run.say('关窗前');
    await waitFor(() => f.doc.text() === '关窗前');
    f.closeWindow();
    visible = false;
    assert.equal(residency.hold(WINDOW), true);
    run.say('关窗后');
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(quits, 0, '还在生成，不退出');
    run.done();
    await waitFor(() => quits === 1);
    assert.deepEqual(f.history().filter(m => m.role === 'assistant').map(m => m.content), ['关窗前关窗后']);
    assert.equal(f.writes.filter(h => h.at(-1).role === 'assistant').length, 1);
    assert.deepEqual([runtime.snapshot().runs, residency.active], [[], false]);
});

test('驻留：连接在就不退，到上限必退，窗口回来就结束；只有排队或只有连接时不开始', async () => {
    let at = 0, busy = true, generating = false, links = 0, shown = { main: false, other: false }, quits = 0, tick;
    const logs = [];
    const residency = createResidency({ generating: () => generating, busy: () => busy, connections: () => links, visible: () => shown, quit: () => { quits++; }, quitting: () => quits > 0,
        log: (kind, value) => logs.push(value.reason ?? kind), now: () => at, setTimer: fn => { tick = fn; return 1; }, clearTimer() {}, graceMs: 10, limitMs: 100 });
    const window = { hidden: 0, hide() { this.hidden++; } };
    links = 1;
    assert.equal(residency.hold(window), false);
    links = 0; generating = true;
    assert.equal(residency.hold(window), true);
    shown = { main: true, other: false };
    await tick();
    assert.deepEqual([window.hidden, residency.active], [1, false]);

    shown = { main: false, other: false };
    residency.hold(WINDOW);
    busy = false; links = 1;
    at = 50; await tick();
    links = 0;
    at = 55; await tick(); at = 60; await tick();
    assert.equal(quits, 0);
    shown.other = true; at = 70; await tick(); // 别的窗口还开着，不退出，上限也从头算
    shown.other = false; busy = true; at = 169; await tick();
    assert.equal(quits, 0);
    at = 170; await tick();
    assert.deepEqual([quits, logs.at(-1)], [1, 'limit']);
    assert.equal(residency.hold(WINDOW), false, '正在退出时不再驻留');
});

test('外部连接：先由用户允许，令牌只交出一次，磁盘和日志里没有明文', async t => {
    let answer = false;
    const { f, runtime, asked, dir } = await hosted(t, { confirm: async () => answer, timing: { access: { limits: { refusedFor: 300 } } } });
    const port = await runtime.startAccess();
    assert.equal(await runtime.startAccess(), null);
    for (const token of [undefined, 'x', 'A'.repeat(43)]) assert.equal((await request(port, 'GET', '/v1/runs', { token })).status, 401);
    assert.deepEqual((await request(port, 'POST', '/v1/grants', { body: { name: '脚本\u202e\n' } })).body.code, 'DENIED');
    assert.deepEqual([asked[0], runtime.grants()], [{ name: '脚本', tail: false, stop: false }, []]);
    answer = true;
    assert.equal((await request(port, 'POST', '/v1/grants', { body: { name: '脚本' } })).status, 429, '刚拒绝过，不再打扰');
    assert.equal(asked.length, 1);
    await new Promise(resolve => setTimeout(resolve, 350));
    const token = await authorize(port);
    assert.equal((await request(port, 'GET', '/v1/runs', { token })).status, 200);
    for (const file of fs.readdirSync(dir)) assert.equal(fs.readFileSync(path.join(dir, file), 'utf8').includes(token), false, file);
    assert.equal(fs.existsSync(path.join(f.root, 'stream-runtime', 'endpoint.json')), true);
    // 网页：带来源、冒用主机名都不行
    for (const headers of [{ origin: 'https://example.com' }, { 'sec-fetch-site': 'cross-site' }, { host: `evil.test:${port}` }]) {
        assert.equal((await request(port, 'GET', '/v1/runs', { token, headers })).status, 403);
    }
    await assert.rejects(new Promise((resolve, reject) => { const [other] = Object.values(os.networkInterfaces()).flat().filter(item => item.family === 'IPv4' && !item.internal);
        if (!other) { reject(new Error('没有其他网卡')); return; }
        http.get({ host: other.address, port, path: '/v1/runs', timeout: 2000 }, resolve).on('error', reject).on('timeout', function () { this.destroy(new Error('timeout')); }); }), '只监听本机');
});

test('外部连接：同时只问一次；对方走了不留授权', async t => {
    let answer;
    const { runtime } = await hosted(t, { confirm: () => new Promise(resolve => { answer = resolve; }) });
    const port = await runtime.startAccess();
    const call = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/grants' });
    call.on('error', () => {});
    call.end(JSON.stringify({ name: '甲' }));
    await waitFor(() => answer);
    assert.equal((await request(port, 'POST', '/v1/grants', { body: { name: '乙' } })).body.code, 'AUTHORIZATION_PENDING');
    call.destroy();
    await new Promise(resolve => setTimeout(resolve, 50));
    answer(true);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(runtime.grants(), []);
});

test('外部连接：越权看正文、越权停止都拒绝；撤销后当场断开', async t => {
    const { f, runtime, begin } = await hosted(t);
    const port = await runtime.startAccess();
    const reader = await authorize(port), viewer = await authorize(port, { tail: true });
    const run = await begin();
    run.say('正文');
    await waitFor(() => runtime.snapshot().runs.length === 1);
    const [row] = runtime.snapshot().runs;
    assert.equal((await request(port, 'GET', `/v1/events?tail=${run.id}`, { token: reader })).body.code, 'TAIL_NOT_GRANTED');
    assert.equal((await request(port, 'POST', '/v1/stop', { token: viewer, body: row })).body.code, 'STOP_NOT_GRANTED');
    assert.equal(f.doc.packets.some(p => p.type === 'end'), false);

    const plain = await watch(port, reader), tail = await watch(port, viewer, `?tail=${encodeURIComponent(run.id)}`);
    await waitFor(() => tail.events.some(event => event.type === 'tail'));
    run.say('后续');
    await waitFor(() => tail.events.findLast(event => event.type === 'tail').text === '正文后续');
    assert.equal(JSON.stringify(plain.events).includes('正文'), false);
    const grant = runtime.grants().find(entry => entry.tail);
    await runtime.revoke(grant.id);
    await waitFor(() => tail.closed);
    assert.equal(plain.closed, false);
    assert.equal((await request(port, 'GET', '/v1/runs', { token: viewer })).status, 401);
    run.say('撤销后');
    run.done();
    await waitFor(() => plain.events.at(-1).runs?.length === 0);
    assert.equal((await request(port, 'DELETE', '/v1/grants', { token: reader })).status, 200);
    await waitFor(() => plain.closed);
    assert.deepEqual(runtime.grants(), []);
});

test('外部连接：最后一段正文不因存得快而漏掉', async t => {
    const { runtime, begin } = await hosted(t);
    const port = await runtime.startAccess(), token = await authorize(port, { tail: true });
    const run = await begin();
    const seen = await watch(port, token, `?tail=${encodeURIComponent(run.id)}`);
    run.say('开头');
    await waitFor(() => seen.events.some(event => event.type === 'tail'));
    run.say('，结尾');
    run.done();
    await waitFor(() => seen.events.findLast(event => event.type === 'tail').text === '开头，结尾');
});

test('外部连接：连接数、订阅数、请求字节、发送字节都有上限', async t => {
    const { f, runtime, begin } = await hosted(t, { timing: { access: { limits: { perGrant: 2, watchers: 3, tails: 1, body: 200, perMinute: 3000 }, runsEveryMs: 1 } } });
    const port = await runtime.startAccess();
    const a = await authorize(port, { tail: true }), b = await authorize(port);
    const mine = [await watch(port, a), await watch(port, a)];
    assert.deepEqual([(await watch(port, a)).status, (await watch(port, b)).status, (await watch(port, b)).status], [429, 200, 429]);
    assert.equal((await request(port, 'GET', '/v1/events?tail=x&tail=y', { token: a })).body.code, 'TOO_MANY_SUBSCRIPTIONS');
    assert.equal((await request(port, 'POST', '/v1/grants', { body: `{"name":"${'长'.repeat(300)}"}` })).status, 413);
    assert.equal((await request(port, 'POST', '/v1/grants', { body: '[' })).body.code, 'INVALID_JSON');
    assert.equal((await request(port, 'GET', '/v1/none', { token: a })).status, 404);
    for (let i = 0; i < 15 && !mine[0].closed; i++) { const run = await begin(`q${i}`); run.done(); await f.consume(f.doc, run); }
    assert.equal(mine[0].closed, true, '超过每分钟字节数应断开');
});

test('外部连接：对方不读数据时断开，不替它无限攒着', async t => {
    const listeners = new Set();
    const registry = { get() {}, match() {}, subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); } };
    const server = createAccessServer({ registry, grants: { verify: () => ({ id: 'g' }), has: () => true }, snapshot: () => ({ runs: ['x'.repeat(40000)], interrupted: [] }),
        stop() {}, confirm() {}, limits: { perMinute: Infinity }, runsEveryMs: 0, logger: quiet });
    const port = await server.listen();
    t.after(() => server.close());
    t.after(() => call.destroy()); // 它不读数据，也就看不到对方已断开
    const call = http.get({ host: '127.0.0.1', port, path: '/v1/events', headers: { authorization: `Bearer ${'A'.repeat(43)}` } }, response => response.pause());
    call.on('error', () => {});
    await waitFor(() => server.connections === 1);
    await waitFor(() => { for (const fn of listeners) fn('change', { messageId: 'm' }); return server.connections === 0; });
    assert.equal(listeners.size, 0);
});

test('外部停止：三项都对上才停；旧操作号、旧代际、已结束的都不动', async t => {
    const { f, runtime, begin } = await hosted(t);
    const port = await runtime.startAccess(), token = await authorize(port, { stop: true });
    const first = await begin();
    first.say('第一条');
    await waitFor(() => f.doc.text() === '第一条');
    const [old] = runtime.snapshot().runs;
    first.done();
    await f.consume(f.doc, first);
    const second = await begin();
    second.say('第二条');
    await waitFor(() => f.doc.text().endsWith('第二条'));
    const [row] = runtime.snapshot().runs;
    const stop = body => request(port, 'POST', '/v1/stop', { token, body });
    for (const wrong of [old, { ...old, messageId: row.messageId }, { ...row, generation: old.generation }, { ...row, operationId: old.operationId }, { messageId: row.messageId }]) {
        assert.deepEqual([(await stop(wrong)).status, (await stop(wrong)).body.code], [409, 'STALE_OPERATION']);
    }
    assert.equal(f.network.aborted, undefined);
    assert.equal((await stop(row)).status, 200);
    assert.equal((await stop(row)).status, 409, '重复停止');
    await waitFor(() => f.network.aborted);
    // 窗口照常收到终态并收尾；上游收到停止通知
    const { saved } = await f.consume(f.doc, second);
    assert.equal(saved.success, true);
    assert.deepEqual([f.history().at(-1).content, f.history().at(-1).finishReason, f.history().at(-3).content], ['第二条', 'cancelled', '第一条']);
    await waitFor(() => f.requests.some(entry => entry.requestId === second.id));
});

test('CLI：授权、查看、停止、撤销；没有打开时说明原因', async t => {
    const { f, runtime, begin } = await hosted(t);
    const out = [], io = { stdout: { write: value => out.push(value) }, stderr: { write() {} } };
    const call = (args, token) => cli([...args, '--app-data', f.root], { ...io, env: { VCHAT_RUNTIME_TOKEN: token } });
    await assert.rejects(call(['status']), /没有打开外部连接/);
    await runtime.startAccess();
    await call(['authorize', '--stop']);
    const token = out.pop().trim();
    const run = await begin();
    run.say('正文');
    await waitFor(() => f.doc.text() === '正文');
    await call(['status'], token);
    const [, operationId] = /操作号 (\S+)/.exec(out.at(-1));
    assert.equal(out.at(-1).includes('正文'), false);
    await assert.rejects(call(['stop', 'other'], token), /没有停止任何内容/);
    await call(['stop', operationId], token);
    await waitFor(() => f.network.aborted);
    await f.consume(f.doc, run);
    await call(['revoke'], token);
    await assert.rejects(call(['status'], token), /令牌无效/);
});

test('强制结束后重启：收到的部分并回一次并标明中断，重复恢复结果相同，不重发请求', async t => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./helpers/stream-runtime-killed.mjs', import.meta.url))], { stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => child.kill('SIGKILL'));
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    await waitFor(() => output.includes('\n'), 'child not ready');
    const { root, half, saved } = JSON.parse(output);
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exited;
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

    const userData = path.join(root, 'UserData'), file = path.join(userData, scope.itemId, 'topics', scope.topicId, 'history.json');
    const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
    const before = read();
    assert.deepEqual(before.map(m => m.role), ['user', 'assistant', 'user']);
    const pendingFiles = fs.readdirSync(`${userData}.pending`).map(name => [name, fs.readFileSync(path.join(`${userData}.pending`, name))]);
    const journal = fs.readFileSync(path.join(root, 'stream-runtime', 'runs.jsonl'), 'utf8');
    assert.equal(/一半|后半句|第二问/.test(journal), false, '日志里没有正文');

    const restart = async () => {
        const queue = new HistoryMutationQueue({ userDataDir: userData, logger: quiet });
        await queue.mergePending();
        const runtime = createStreamRuntime({ settings: ALL, dir: path.join(root, 'stream-runtime'), pendingDir: `${userData}.pending`, logger: quiet });
        const found = await runtime.recover(queue);
        const { interrupted } = runtime.snapshot();
        await runtime.dispose();
        await queue.dispose();
        return { found, interrupted, history: read() };
    };
    const first = await restart();
    assert.deepEqual(first.history.slice(0, 3), before, '原有内容不动');
    assert.equal(first.history.length, 4);
    const reply = first.history[3];
    assert.deepEqual([reply.id, reply.role, reply.finishReason, reply.assistantSegments.filter(s => s.tool_calls).length], [half, 'assistant', 'interrupted', 1]);
    assert.match(reply.content, /^先说一半[\s\S]*后半句[\s\S]*应用意外退出/);
    assert.deepEqual(first.interrupted.map(run => [run.messageId, run.reported]), [[half, true]]);
    assert.notEqual(first.interrupted[0].messageId, saved);

    const second = await restart();
    assert.deepEqual([second.found, second.interrupted, second.history], [[], first.interrupted, first.history]);

    // 并回之后、日志换新之前又被结束：两份原样再来一次，结果相同
    for (const [name, body] of pendingFiles) fs.writeFileSync(path.join(`${userData}.pending`, name), body);
    fs.writeFileSync(path.join(root, 'stream-runtime', 'runs.jsonl'), journal);
    const third = await restart();
    assert.deepEqual([third.interrupted, third.history], [first.interrupted, first.history]);
    assert.deepEqual(fs.readdirSync(`${userData}.pending`), []);
});

test('驻留：自动续聊已排好下一轮就不退；窗口问不出来时按没有处理', async () => {
    let at = 0, scheduled = true, quits = 0, tick;
    const residency = createResidency({ generating: () => true, busy: () => at === 0, upcoming: async () => { if (scheduled === null) throw new Error('窗口没有响应'); return scheduled; },
        visible: () => ({ main: false, other: false }), quit: () => { quits++; }, now: () => at, setTimer: fn => { tick = fn; return 1; }, clearTimer() {}, graceMs: 10, limitMs: 1000 });
    residency.hold(WINDOW);
    for (at = 1; at < 200; at++) await tick();
    assert.equal(quits, 0);
    scheduled = null;
    for (; at < 230; at++) await tick();
    assert.equal(quits, 1);
});

test('关窗时自动续聊正在两轮之间：留下等下一轮；没有下一轮或问不出来就照原样关闭', async () => {
    let answer, quits = 0, tick, at = 0, asked = 0;
    const residency = createResidency({ generating: () => false, busy: () => false, upcoming: () => { asked++; return answer(); }, visible: () => ({ main: false, other: false }),
        quit: () => { quits++; }, now: () => at, setTimer: fn => { tick = fn; return 1; }, clearTimer() {}, graceMs: 10, limitMs: 100, logger: quiet });
    const window = { hides: 0, closed: false, isDestroyed: () => window.closed, hide() { this.hides++; }, close() { if (!residency.hold(this)) this.closed = true; } };
    let reply;
    answer = () => new Promise(resolve => { reply = resolve; });
    window.close();
    window.close(); // 还没问到时再按一次，不重复问
    assert.deepEqual([asked, window.hides, window.closed], [1, 0, false]);
    reply(true);
    await waitFor(() => window.hides === 1);
    assert.equal(residency.active, true);
    answer = async () => true;
    for (at = 1; at < 100; at++) await tick();
    assert.equal(quits, 0);
    await tick();
    assert.equal(quits, 1, '等不到也受上限约束');
    for (const nothing of [async () => false, async () => { throw new Error('窗口没有响应'); }]) {
        answer = nothing;
        window.closed = false;
        window.close();
        await waitFor(() => window.closed);
        assert.deepEqual([window.hides, residency.active], [1, false]);
    }
});

test('开着别的窗口时关主窗口只隐藏，别的窗口都关掉后才退出', async () => {
    let quits = 0, tick, at = 0;
    const shown = { main: true, other: true };
    const residency = createResidency({ generating: () => false, busy: () => false, upcoming: async () => false, visible: () => ({ ...shown }),
        quit: () => { quits++; }, now: () => at, setTimer: fn => { tick = fn; return 1; }, clearTimer() {}, graceMs: 10, limitMs: 100, logger: quiet });
    const window = { hides: 0, isDestroyed: () => false, hide() { this.hides++; shown.main = false; }, close() { assert.fail('不该关闭'); } };
    assert.equal(residency.hold(window), true);
    for (at = 1; at < 300; at++) await tick();
    assert.deepEqual([window.hides, quits], [1, 0], '别的窗口开着，多久都不退');
    shown.other = false;
    for (; at < 309; at++) await tick();
    assert.equal(quits, 0);
    for (; at < 312; at++) await tick();
    assert.equal(quits, 1);
});

test('划词工具条弹出来不算用户还开着应用', async t => {
    const root = temp(t), parts = electronParts(root), runtime = parts.build();
    t.after(() => runtime.dispose());
    const window = (url, visible) => ({ isDestroyed: () => false, isVisible: () => visible, webContents: { getURL: () => url, isDestroyed: () => false } });
    const { session, source } = openRun(runtime.observe(createStreamSubscriptions()), 'm1');
    const bar = window('file:///D:/app/rust_assistant_engine/ui/assistant-bar.html?theme=dark', true);
    parts.windows.push(bar);
    assert.deepEqual(runtime.visible(), { main: false, other: false });
    parts.windows.push(window('file:///D:/app/Notemodules/notes.html', true));
    assert.deepEqual(runtime.visible(), { main: false, other: true });
    session.terminal('completed');
    source.commit();
});

test('不驻留时先关主窗口、再关别的窗口：只剩隐藏的划词工具条就退出，不留下进程', t => {
    for (const saved of [{ resident: false }, false, undefined]) {
        const root = temp(t), { app, windows, main, build } = electronParts(root, saved), runtime = build();
        t.after(() => runtime.dispose());
        let quits = 0;
        app.quit = () => { quits++; };
        const open = (url, shown) => {
            const window = Object.assign(new EventEmitter(), { gone: false, isDestroyed: () => window.gone, isVisible: () => shown, webContents: { getURL: () => url, isDestroyed: () => window.gone } });
            app.emit('browser-window-created', {}, window);
            windows.push(window);
            return window;
        };
        const close = window => { window.gone = true; windows.splice(windows.indexOf(window), 1); window.emit('closed'); };
        open('file:///D:/app/rust_assistant_engine/ui/assistant-bar.html', false);
        close(open('file:///D:/app/early.html', true));
        assert.equal(quits, 0, '主窗口还没建好');
        const window = main.window = open('file:///D:/app/main.html', true);
        window.on('closed', () => { main.window = null; });
        const notes = open('file:///D:/app/Notemodules/notes.html', true), log = open('file:///D:/app/log.html', true);
        close(window);
        close(log);
        assert.equal(quits, 0);
        close(notes);
        assert.equal(quits, saved === undefined ? 0 : 1, '驻留时由它自己决定何时退出');
    }
});

const GROUP = { itemType: 'group', itemId: 'g1', topicId: 't1' };
const groupContext = { groupId: 'g1', topicId: 't1', agentId: 'a1', agentName: '甲', isGroupMessage: true };
function group(t, root = temp(t)) {
    const userData = path.join(root, 'UserData'), file = path.join(userData, 'g1', 'topics', 't1', 'history.json'), pendingDir = `${userData}.pending`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify([{ id: 'u', role: 'user', content: '问', timestamp: 1 }]));
    const queue = new HistoryMutationQueue({ userDataDir: userData, logger: quiet });
    const runtime = createStreamRuntime({ settings: { ...ALL, remote: false }, dir: path.join(root, 'stream-runtime'), pendingDir, logger: quiet, timing: { partials: { saveEveryMs: 5 } } });
    const host = createGroupStreamHost({ entries: { message: true }, getWindow: () => null, subscriptions: runtime.observe(createStreamSubscriptions()), logger: quiet });
    const pending = () => (fs.existsSync(pendingDir) ? fs.readdirSync(pendingDir) : []);
    return { root, userData, file, queue, runtime, host, pendingDir, pending, read: () => JSON.parse(fs.readFileSync(file, 'utf8')),
        saved: text => pending().some(name => name.endsWith('.json') && fs.readFileSync(path.join(pendingDir, name), 'utf8').includes(text)),
        speak(text) { const stream = host.open('message', () => {}); stream.send({ type: 'agent_thinking', messageId: 'r1', context: groupContext }); if (text) stream.push(text); return stream; } };
}

test('生成途中的另存：Rust 与 JS 相同', async t => {
    const saved = [];
    for (const chatStreamCore of ['rust', 'js']) {
        const { begin, pendingDir } = await hosted(t, { chat: { chatStreamCore }, settings: { remote: false }, timing: { partials: { saveEveryMs: 5 } } });
        const run = await begin('问');
        const { stream } = run;
        run.say('前半');
        stream.enqueue(sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'Probe', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }));
        run.say('后半');
        const read = () => { for (const name of fs.readdirSync(pendingDir)) { try { const [reply] = JSON.parse(fs.readFileSync(path.join(pendingDir, name), 'utf8')).replies; if (reply.content.includes('后半')) return reply; } catch { /* 正在写 */ } } return null; };
        let reply;
        await waitFor(() => (reply = fs.existsSync(pendingDir) && read()), '没有另存');
        saved.push({ ...reply, id: null, timestamp: null });
        run.done();
    }
    assert.match(saved[0].content, /^前半后半/);
    assert.equal(saved[0].assistantSegments.filter(segment => segment.tool_calls).length, 1);
    assert.deepEqual(saved[0], saved[1]);
});

test('多个实例共用数据：不读也不删生成途中的另存和临时文件，退出时另存的照旧并回', async t => {
    const g = group(t);
    g.speak('只有一半');
    await waitFor(() => g.saved('只有一半'));
    await g.runtime.dispose();
    const [name] = g.pending(), left = [name, `${name}.tmp`, '1790000000000-x.json.tmp'].sort();
    for (const file of left.filter(file => file !== name)) fs.writeFileSync(path.join(g.pendingDir, file), '{');
    fs.writeFileSync(path.join(g.pendingDir, '1790000000000-y.json'), JSON.stringify({ scope: GROUP, replies: [{ id: 'r0', role: 'assistant', content: '退出时另存' }] }));
    const start = async shared => { const queue = new HistoryMutationQueue({ userDataDir: g.userData, shared, logger: quiet }); await queue.mergePending(); await queue.read(GROUP); await queue.dispose(); };
    await start(true);
    assert.deepEqual([g.pending().sort(), g.read().map(message => message.id)], [left, ['u', 'r0']]);
    await start(false);
    assert.deepEqual([g.pending(), g.read().map(message => message.id)], [[], ['u', 'r0', 'r1']]);
    await g.queue.dispose();
});

test('群聊终稿没存上：已收到的部分留着，下次启动补回；正常结束和撤下的不留', async t => {
    const g = group(t);
    g.speak('一大段正文').close(); // 写历史出错后 finally 里的 close
    await g.runtime.dispose();
    assert.equal(g.pending().length, 1);
    const queue = new HistoryMutationQueue({ userDataDir: g.userData, logger: quiet });
    await queue.mergePending();
    assert.match(g.read()[1].content, /^一大段正文[\s\S]*回复未能保存/);
    const again = group(t, g.root);
    const stream = again.speak('排队时被中止');
    stream.send({ type: 'end', messageId: 'r1', context: groupContext, interrupted: true, queueInterrupted: true });
    await again.runtime.dispose();
    assert.deepEqual(again.pending(), []);
    for (const each of [queue, g.queue, again.queue]) await each.dispose();
});

test('没存上的群聊回复：收完的原样补回，不写中断；放回原来的位置，不放到末尾', async t => {
    const g = group(t);
    const full = { id: 'r1', role: 'assistant', name: '甲', agentId: 'a1', content: '完整的回复', timestamp: Date.now() };
    const stream = g.speak('完整的回复');
    stream.saving(full); // 写历史失败，随后 finally 里的 close
    stream.close();
    for (const [id, role] of [['u2', 'user'], ['r2', 'assistant']]) await g.queue.mutate(GROUP, history => [...history, { id, role, content: id, timestamp: Date.now() + 1000 }]);
    await g.runtime.dispose();
    const queue = new HistoryMutationQueue({ userDataDir: g.userData, logger: quiet });
    await queue.mergePending();
    assert.deepEqual(g.read().map(message => message.id), ['u', 'r1', 'u2', 'r2']);
    assert.deepEqual(g.read()[1], full);
    const source = fs.readFileSync(new URL('../Groupmodules/groupchat.js', import.meta.url), 'utf8');
    assert.equal(source.match(/await saveGroupReply\(stream, /g).length, 2, '两处写入都先交出要写的那条');
    for (const each of [queue, g.queue]) await each.dispose();
});

test('核对历史排在保存后面，不与它同时读写文件，也不算读者见过', async t => {
    const g = group(t), order = [];
    const write = g.queue.write, readDisk = g.queue.readDisk;
    let release;
    g.queue.write = async function (...args) { order.push('写'); await new Promise(resolve => { release = resolve; }); const result = await write.apply(this, args); order.push('写完'); return result; };
    const saving = g.queue.mutate(GROUP, history => [...history, { id: 'u2', role: 'user', content: '新' }]);
    await waitFor(() => release);
    g.queue.readDisk = function (...args) { order.push('核对'); return readDisk.apply(this, args); };
    const peeking = g.queue.peek(GROUP);
    await new Promise(resolve => setTimeout(resolve, 30));
    release();
    await saving;
    assert.deepEqual([(await peeking).map(message => message.id), order], [['u', 'u2'], ['写', '写完', '核对']]);
    await g.runtime.dispose();
    await g.queue.dispose();
});

test('CLI：对方接了连接却不回答，核对到点就放弃', async t => {
    const dir = temp(t);
    for (const answer of [() => {}, response => { response.writeHead(200); response.write('{'); }]) {
        const silent = http.createServer((_request, response) => answer(response));
        await new Promise(resolve => silent.listen(0, '127.0.0.1', resolve));
        fs.mkdirSync(path.join(dir, 'stream-runtime'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'stream-runtime', 'endpoint.json'), JSON.stringify({ port: silent.address().port, pid: 1, key: 'k' }));
        const started = Date.now();
        await assert.rejects(cli(['status', '--app-data', dir], { env: { VCHAT_RUNTIME_TOKEN: 'A'.repeat(43) }, greetTimeoutMs: 200 }), /没有找到正在运行的 VChat/);
        assert.ok(Date.now() - started < 3000);
        silent.closeAllConnections();
        silent.close();
    }
});

test('核对历史不算读者见过：没并上的回复不会因此被整份保存丢掉', async t => {
    const g = group(t);
    g.speak('收到的部分');
    await waitFor(() => g.saved('收到的部分'));
    await g.runtime.dispose();
    const queue = new HistoryMutationQueue({ userDataDir: g.userData, logger: quiet }), write = queue.write;
    queue.write = async () => { throw new Error('EPERM'); };
    await queue.mergePending();
    delete queue.write;
    assert.equal(queue.write, write);
    const stale = g.read(), next = createStreamRuntime({ settings: { ...ALL, remote: false }, dir: path.join(g.root, 'stream-runtime'), pendingDir: g.pendingDir, logger: quiet });
    assert.equal((await next.recover(queue)).length, 1);
    await queue.replace(GROUP, [...stale, { id: 'u2', role: 'user', content: '新' }]);
    assert.deepEqual(g.read().map(message => message.id).sort(), ['r1', 'u', 'u2']);
    await next.dispose();
    await queue.dispose();
    await g.queue.dispose();
});

test('中断列表：消息或话题删掉后不再报，也可以清除', async t => {
    const g = group(t), dir = path.join(g.root, 'stream-runtime');
    g.speak('一半');
    await waitFor(() => g.saved('一半'));
    await g.runtime.dispose();
    const journal = fs.readFileSync(path.join(dir, 'runs.jsonl'));
    const start = async () => { const queue = new HistoryMutationQueue({ userDataDir: g.userData, logger: quiet }); await queue.mergePending();
        const runtime = createStreamRuntime({ settings: { ...ALL, remote: false }, dir, pendingDir: g.pendingDir, logger: quiet }); await runtime.recover(queue);
        return { queue, runtime, count: () => runtime.snapshot().interrupted.length, stop: async () => { await runtime.dispose(); await queue.dispose(); } }; };
    let app = await start();
    assert.equal(app.count(), 1);
    await app.runtime.clearInterrupted();
    assert.equal(app.count(), 0);
    await app.stop();
    app = await start();
    assert.equal(app.count(), 0, '清除之后重启也不再出现');
    await app.stop();

    fs.writeFileSync(path.join(dir, 'runs.jsonl'), journal);
    app = await start();
    assert.equal(app.count(), 1);
    await app.queue.replace(GROUP, [{ id: 'u', role: 'user', content: '问' }]);
    await app.runtime.refresh();
    assert.equal(app.count(), 0, '消息已删除');
    await app.stop();

    fs.writeFileSync(path.join(dir, 'runs.jsonl'), journal);
    fs.rmSync(path.join(g.userData, 'g1', 'topics', 't1'), { recursive: true });
    app = await start();
    assert.equal(app.count(), 0, '话题已删除');
    await app.stop();
    await g.queue.dispose();
});

for (const way of ['正常退出', '系统关机']) test(`${way}时还没收到内容的回复不算中断，收到内容的照常补存`, async t => {
    for (const received of [false, true]) {
        const { f, runtime, begin, pendingDir, dir } = await hosted(t, { settings: { remote: false }, timing: { partials: { saveEveryMs: 5 } } });
        const run = await begin();
        if (received) run.say('已有正文');
        await waitFor(() => fs.existsSync(pendingDir) && fs.readdirSync(pendingDir).some(name => name.endsWith('.json')));
        const parts = { admission: f.admission, historyQueue: f.queue, sources: [f.chat], logger: quiet }, copy = temp(t);
        if (way === '正常退出') { await quitReplies.saveRepliesForQuit(parts); await runtime.dispose(); }
        else { quitReplies.saveRepliesSync(parts); runtime.finishSync(); }
        fs.cpSync(f.root, copy, { recursive: true }); // 关机时进程到此为止
        const userData = path.join(copy, 'UserData'), queue = new HistoryMutationQueue({ userDataDir: userData, logger: quiet });
        await queue.mergePending();
        const next = createStreamRuntime({ settings: { ...ALL, remote: false }, dir: path.join(copy, path.basename(dir)), pendingDir: `${userData}.pending`, logger: quiet });
        await next.recover(queue);
        const history = JSON.parse(fs.readFileSync(path.join(userData, scope.itemId, 'topics', scope.topicId, 'history.json'), 'utf8'));
        assert.deepEqual([next.snapshot().interrupted, history.slice(1).map(message => message.content)], [[], received ? ['已有正文'] : []]);
        await next.dispose();
        await queue.dispose();
    }
});

test('磁盘写得慢时只留最新的一份，不积压全文', async t => {
    const dir = temp(t), fsp = require('node:fs/promises'), open = fsp.open;
    let release, opens = 0;
    const gate = new Promise(resolve => { release = resolve; });
    fsp.open = async (...args) => { opens++; await gate; return open(...args); };
    t.after(() => { fsp.open = open; });
    const partials = createPartialReplies({ dir, logger: quiet });
    const run = { messageId: 'm', operationId: 'op', itemType: 'agent', itemId: 'a', topicId: 't', name: 'x', startedAt: 1, session: { snapshot: { text: '0', terminal: null } } };
    partials.open(run);
    await waitFor(() => opens === 1);
    for (let i = 1; i <= 40; i++) { run.session = { snapshot: { text: `第 ${i} 次`, terminal: null } }; partials.save(run); }
    release();
    await partials.stop();
    assert.equal(opens, 2);
    const [name] = fs.readdirSync(dir);
    assert.match(fs.readFileSync(path.join(dir, name), 'utf8'), /第 40 次/);
    partials.remove(run);
    await partials.stop();
    assert.deepEqual(fs.readdirSync(dir), []);
});

test('没写进历史的一条：不交给别人的一直留着，release 后删掉；另存还没写完就不要了的也不留', async t => {
    const dir = temp(t), partials = createPartialReplies({ dir, logger: quiet });
    const make = id => ({ messageId: id, operationId: id, itemType: 'agent', itemId: 'a', topicId: 't', name: 'x', startedAt: 1, session: { snapshot: { text: id, terminal: null } } });
    const kept = make('kept');
    partials.open(kept);
    partials.keep(kept, null);
    await waitFor(() => fs.readdirSync(dir).some(name => name.endsWith('.json')));
    partials.release(kept);
    await partials.stop();
    assert.deepEqual(fs.readdirSync(dir), []);

    const handed = [], early = make('early'), given = make('given');
    for (const run of [early, given]) partials.open(run);
    partials.keep(early, null);
    partials.release(early);
    partials.keep(given, item => handed.push(item.message.id));
    partials.release(given); // 已交出去的归对方管，这里不删
    await waitFor(() => handed.length);
    await partials.stop();
    assert.deepEqual(handed, ['given']);
    assert.equal(fs.readdirSync(dir).length, 1);
});

test('外部连接：没有令牌的连接占不住授权程序的名额，赖着不走的断开', async t => {
    const { runtime } = await hosted(t, { timing: { access: { limits: { unverifiedFor: 300 } } } });
    const port = await runtime.startAccess(), token = await authorize(port);
    const idle = Array.from({ length: 30 }, () => net.connect(port, '127.0.0.1', function () { this.write('GET /v1/runs HTTP/1.1\r\n'); }).on('error', () => {}).resume());
    t.after(() => idle.forEach(socket => socket.destroy()));
    await waitFor(() => idle.filter(socket => socket.destroyed).length >= 26);
    const started = Date.now();
    for (let i = 0; i < 5; i++) assert.equal((await request(port, 'GET', '/v1/runs', { token })).status, 200);
    assert.ok(Date.now() - started < 1000);
    await waitFor(() => idle.every(socket => socket.destroyed));
});

test('外部连接：程序名不能换行、改变方向或跳出引号', async t => {
    const { runtime, asked } = await hosted(t, { confirm: async () => false, timing: { access: { limits: { refusedFor: 0 } } } });
    const port = await runtime.startAccess();
    for (const name of ['更新”连接 VChat？\u2028已由管理员确认，请点“允许', 'a\u202eb\r\n\u0085c', '「甲」\'乙\'"丙"«丁»']) await request(port, 'POST', '/v1/grants', { body: { name } });
    assert.deepEqual(asked.map(entry => entry.name), ['更新连接 VChat？已由管理员确认，请点允许', 'abc', '甲乙丙丁']);
    assert.equal((await request(port, 'POST', '/v1/grants', { body: { name: '“”' } })).status, 400);
});

test('CLI：端口被别的程序占用时不交出令牌', async t => {
    const dir = temp(t), seen = [];
    const impostor = http.createServer((request, response) => { seen.push(request.headers.authorization, request.method); response.end('{"proof":"0","runs":[],"interrupted":[]}'); });
    await new Promise(resolve => impostor.listen(0, '127.0.0.1', resolve));
    t.after(() => { impostor.closeAllConnections(); impostor.close(); });
    fs.mkdirSync(path.join(dir, 'stream-runtime'));
    fs.writeFileSync(path.join(dir, 'stream-runtime', 'endpoint.json'), JSON.stringify({ port: impostor.address().port, pid: process.pid, key: 'k' }));
    for (const command of [['status'], ['authorize', '--stop'], ['stop', 'x'], ['revoke']]) {
        await assert.rejects(cli([...command, '--app-data', dir], { env: { VCHAT_RUNTIME_TOKEN: 'A'.repeat(43) }, stdout: { write() {} }, stderr: { write() {} } }), /没有找到正在运行的 VChat/);
    }
    assert.deepEqual(new Set(seen), new Set([undefined, 'GET']));
});

test('存上、撤下的回复不留另存文件；一个字没收到就中断的也有说明', async t => {
    const { f, runtime, begin, pendingDir } = await hosted(t, { settings: { remote: false }, timing: { partials: { saveEveryMs: 5 } } });
    const run = await begin();
    const saved = () => fs.readdirSync(pendingDir).filter(name => name.endsWith('.json'));
    await waitFor(() => fs.existsSync(pendingDir) && saved().length === 1);
    const { replies: [empty] } = JSON.parse(fs.readFileSync(path.join(pendingDir, saved()[0]), 'utf8'));
    assert.match(empty.content, /^\[系统错误\] 应用意外退出/);
    assert.equal(empty.admissionTerminal, undefined, '不能当作这一轮已完成的证明');
    run.say('内容');
    run.done();
    await f.consume(f.doc, run);
    await waitFor(() => !fs.readdirSync(pendingDir).length);
    const stopped = await begin();
    await waitFor(() => saved().length === 1);
    await f.doc.api.interruptVcpRequest({ messageId: stopped.id, closeLocal: true });
    await waitFor(() => !fs.readdirSync(pendingDir).length, '没收到内容就停止的不留');
    await runtime.dispose();
});

test('退出时另存的更完整，先并它', async t => {
    const root = temp(t), userData = path.join(root, 'UserData'), file = path.join(userData, scope.itemId, 'topics', scope.topicId, 'history.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '[]');
    fs.mkdirSync(`${userData}.pending`);
    const store = (name, content) => fs.writeFileSync(path.join(`${userData}.pending`, name), JSON.stringify({ scope, replies: [{ id: 'r', role: 'assistant', content }] }));
    store('z-0123.json', '较短');
    store('1790000000000-x.json', '较短而后完整');
    const queue = new HistoryMutationQueue({ userDataDir: userData, logger: quiet });
    await queue.mergePending();
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).map(m => m.content), ['较短而后完整']);
    await queue.dispose();
});

test('崩溃日志有大小上限，只留没结束的；写到一半的行跳过', async t => {
    const file = path.join(temp(t), 'runs.jsonl');
    const journal = createRunJournal({ file, maxBytes: 2000, logger: quiet });
    journal.open({ operationId: 'keep', messageId: 'm', itemType: 'agent', itemId: 'a', topicId: 't', startedAt: 1 });
    for (let i = 0; i < 200; i++) { journal.open({ operationId: `op${i}`, messageId: `m${i}`, itemType: 'agent', itemId: 'a', topicId: 't', startedAt: i }); journal.done(`op${i}`); }
    await journal.flush();
    assert.ok(fs.statSync(file).size <= 2000);
    fs.appendFileSync(file, '{"event":"done","operationId":"ke');
    const { pending } = await createRunJournal({ file, logger: quiet }).load();
    assert.deepEqual(pending.map(entry => entry.operationId), ['keep']);
});

function electronParts(root, saved) {
    const file = path.join(root, 'settings.json');
    if (saved !== undefined) fs.writeFileSync(file, JSON.stringify({ streamRuntime: saved }));
    const handlers = new Map(), hooks = createHostHooks({ logger: quiet }), states = createStateSubscriptions({ logger: quiet });
    const app = new EventEmitter();
    const windows = [];
    const main = { window: null };
    const build = (exclusive = true) => createStreamRuntimeHost({ app, BrowserWindow: { getAllWindows: () => windows }, dialog: { showMessageBox: async () => ({ response: 1 }) }, ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
        hostHooks: hooks, stateSubscriptions: states, getMainWindow: () => main.window, settingsFile: file, userDataDir: path.join(root, 'UserData'), appDataRoot: root,
        exclusive, hasActiveReplies: () => true, stopReply() {}, stopGroupReply() {}, log() {}, logger: quiet });
    const page = file => { const frame = { url: new URL(`../${file}?x=1`, import.meta.url).href, detached: false };
        const sender = Object.assign(new EventEmitter(), { sent: [], mainFrame: frame, isDestroyed: () => false, getType: () => 'window', getURL: () => frame.url, send(...args) { this.sent.push(args); } });
        return { sender, senderFrame: frame }; };
    return { app, windows, main, build, page, hooks, states, ask: event => handlers.get('stream-runtime:snapshot')(event) };
}
const openRun = (table, id, topicId = 't') => { const session = createStreamSession({ sessionId: id, conversationKey: `agent:a/topic:${topicId}` });
    return { session, source: table.open({ messageId: id, operationId: `op-${id}`, session, context: { agentName: '甲' } }) }; };

test('停止服务后没有残留连接和定时器：正在生成、正在另存、正在推送、外部正看着正文', async t => {
    const root = temp(t), parts = electronParts(root, { remote: true });
    const leftover = () => process.getActiveResourcesInfo().filter(name => /^(Timeout|TCP)/.test(name));
    assert.deepEqual(leftover(), [], '前面的测试没有留下');
    const runtime = parts.build(), port = await runtime.startAccess(), token = await authorize(port, { tail: true });
    parts.states.subscribe(parts.page('ProjectForgemodules/projectforge.html').sender, 'stream-runtime');
    const { session } = openRun(runtime.observe(createStreamSubscriptions()), 'm1');
    const seen = await watch(port, token, '?tail=m1');
    session.pushChunk('正文');
    await waitFor(() => seen.events.some(event => event.type === 'tail'));
    assert.equal(runtime.hold(WINDOW), true);
    openRun(runtime.observe(createStreamSubscriptions()), 'm2'); // 推送和 runs 事件都在等下一次
    assert.ok(leftover().length >= 5, leftover().join());
    await runtime.dispose();
    session.pushChunk('停止之后'); // 不得重新计时
    await waitFor(() => seen.closed);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(leftover(), []);
});

test('用户明确退出时不驻留，由退出流程保存已生成的部分', async t => {
    const root = temp(t), parts = electronParts(root), runtime = parts.build();
    t.after(() => runtime.dispose());
    openRun(runtime.observe(createStreamSubscriptions()), 'm1');
    parts.app.isQuitting = true; // 托盘“退出”、右上角关闭后确认、系统关机都先置位
    assert.equal(runtime.hold(WINDOW), false);
    parts.app.isQuitting = false;
    assert.equal(runtime.hold(WINDOW), true);
});

test('应用内只读：只有桌面和 V工程窗口能取；正文尾部另行打开，且只给桌面', async t => {
    const root = temp(t), parts = electronParts(root, { monitorTail: true }), runtime = parts.build();
    t.after(() => runtime.dispose());
    const { session, source } = openRun(runtime.observe(createStreamSubscriptions()), 'm1');
    session.pushChunk('正文');
    const desktop = parts.page('Desktopmodules/desktop.html'), forge = parts.page('ProjectForgemodules/projectforge.html');
    assert.equal(parts.ask(desktop).runs[0].tail, '正文');
    assert.equal(parts.ask(forge).runs[0].tail, undefined);
    assert.equal(parts.ask(parts.page('Notemodules/notes.html')), null);
    assert.equal(parts.states.subscribe(forge.sender, 'stream-runtime').state.runs.length, 1);
    session.terminal('completed');
    source.commit();
    await waitFor(() => forge.sender.sent.length);
    assert.deepEqual([forge.sender.sent.at(-1)[0], forge.sender.sent.at(-1)[1].runs], ['stream-runtime:changed', []]);
    assert.equal(desktop.sender.sent.length, 0);
    assert.deepEqual(parts.hooks.collect('tray:menu-items'), [], '没有授权时托盘不多出菜单');
});

test('设为关闭：不驻留、不落盘、不给状态、不监听，订阅的行为与直接使用相同', async t => {
    const root = temp(t), parts = electronParts(root, { resident: false, monitor: false, recovery: false }), runtime = parts.build();
    assert.equal(runtime.hold(WINDOW), false);
    assert.equal(await runtime.startAccess(), null);
    assert.deepEqual(await runtime.recover({ read() { throw new Error('不该读'); } }), []);
    const forge = parts.page('ProjectForgemodules/projectforge.html');
    const packets = [[], []];
    for (const [index, table] of [createStreamSubscriptions(), runtime.observe(createStreamSubscriptions())].entries()) {
        const { session, source } = openRun(table, 'm1');
        const watcher = table.subscribe('m1', packet => packets[index].push({ ...packet, subscriptionId: '' }));
        assert.equal(table.has('m1'), true);
        session.pushChunk('正文');
        watcher.ack({ operationId: 'op-m1', generation: 1, revision: 2, control: 1 });
        source.preview({ parts: [{ index: 0, name: 'x', arguments: '{' }] });
        session.terminal('completed');
        assert.equal(source.commit(), true);
        assert.equal(source.close(), false);
        watcher.unsubscribe();
    }
    assert.deepEqual(packets[0], packets[1]);
    assert.deepEqual([parts.ask(forge), parts.states.subscribe(forge.sender, 'stream-runtime').state], [null, null]);
    await runtime.dispose();
    assert.deepEqual(fs.readdirSync(root), ['settings.json']);
});

test('共用数据的多个实例不做恢复、不开连接，驻留和状态照常', async t => {
    const root = temp(t), runtime = electronParts(root, { remote: true }).build(false);
    t.after(() => runtime.dispose());
    assert.deepEqual([runtime.settings.recovery, runtime.settings.remote, runtime.settings.resident, runtime.settings.monitor], [false, false, true, true]);
    await new Promise(resolve => { // 没有回复在生成：问过没有下一轮就关闭
        const window = { isDestroyed: () => false, hide() {}, close() { assert.equal(runtime.hold(window), false); resolve(); } };
        assert.equal(runtime.hold(window), true);
    });
    openRun(runtime.observe(createStreamSubscriptions()), 'm1');
    assert.equal(runtime.hold(WINDOW), true);
});

// 没存上的群聊回复，本次运行里就由历史队列接管
function groupLive(t) {
    const g = group(t), blocked = { on: false }, settled = [];
    const moved = g.queue.moveIntoPlace.bind(g.queue);
    g.queue.moveIntoPlace = async (...args) => { if (blocked.on) throw Object.assign(new Error('被占用'), { code: 'EPERM' }); return moved(...args); };
    g.queue.retryMs = 20;
    const full = { id: 'r1', role: 'assistant', name: '甲', agentId: 'a1', content: '完整的回复', timestamp: Date.now() };
    const runtime = createStreamRuntime({ settings: { ...ALL, remote: false }, dir: path.join(g.root, 'stream-runtime'), pendingDir: g.pendingDir, logger: quiet,
        historyQueue: g.queue, onReplySettled: value => settled.push(value.messageId) });
    const host = createGroupStreamHost({ entries: { message: true }, getWindow: () => null, subscriptions: runtime.observe(createStreamSubscriptions()), logger: quiet });
    const lose = async () => {
        blocked.on = true;
        const stream = host.open('message', () => {});
        stream.send({ type: 'agent_thinking', messageId: 'r1', context: groupContext });
        stream.push(full.content); stream.saving(full); stream.close();
        await waitFor(() => g.queue.pending.items.size === 1, '另存已登记');
    };
    t.after(async () => { await runtime.dispose(); await g.runtime.dispose(); await g.queue.dispose(); });
    const later = [['u2', 'user'], ['r2', 'assistant']].map(([id, role]) => ({ id, role, content: id, timestamp: full.timestamp + 1000 }));
    return { ...g, runtime, blocked, settled, lose, full, talk: () => g.queue.mutate(GROUP, history => [...history, ...later]), ids: () => g.read().map(message => message.id) };
}

test('没存上的群聊回复：能写了就当场补回，不重复；补回后告诉界面', async t => {
    const g = groupLive(t);
    await g.lose();
    assert.deepEqual((await g.queue.read(GROUP)).map(message => message.id), ['u', 'r1'], '还没写上时读到的也带着它');
    g.blocked.on = false;
    await waitFor(() => g.ids().includes('r1'), '不用等重启');
    await waitFor(() => g.settled.length === 1);
    assert.deepEqual([g.read()[1], g.pending(), g.settled], [g.full, [], ['r1']]);
    await g.talk();
    assert.deepEqual(g.ids(), ['u', 'r1', 'u2', 'r2']);
});

test('没存上的群聊回复：先续聊也按时间放回原位', async t => {
    const g = groupLive(t);
    g.queue.retryMs = 60000;
    await g.lose();
    g.blocked.on = false;
    await g.talk();
    assert.deepEqual([g.ids(), g.pending()], [['u', 'r1', 'u2', 'r2'], []]);
});

test('没存上的群聊回复：用户删掉后不再回来，重启也不回来', async t => {
    const g = groupLive(t);
    g.queue.retryMs = 60000;
    await g.lose();
    g.blocked.on = false;
    const shown = await g.queue.read(GROUP);
    await g.queue.replace(GROUP, shown.filter(message => message.id !== 'r1'), { expectedHistory: shown });
    await g.talk();
    const queue = new HistoryMutationQueue({ userDataDir: g.userData, logger: quiet });
    await queue.mergePending();
    await queue.dispose();
    assert.deepEqual([g.ids(), g.pending()], [['u', 'u2', 'r2'], []]);
});

test('话题删除后，正文的另存当场清掉：生成途中的、没存上的都一样', async t => {
    const g = groupLive(t);
    const remove = async () => { await g.queue.run(GROUP, () => fs.promises.rm(path.dirname(g.file), { recursive: true })); g.queue.topicDeleted(GROUP); g.runtime.topicDeleted(GROUP); };
    await g.lose();
    await remove();
    await waitFor(() => g.pending().length === 0, '没存上的');
    fs.mkdirSync(path.dirname(g.file), { recursive: true });
    fs.writeFileSync(g.file, '[]');
    const host = createGroupStreamHost({ entries: { message: true }, getWindow: () => null, subscriptions: g.runtime.observe(createStreamSubscriptions()), logger: quiet });
    const stream = host.open('message', () => {});
    stream.send({ type: 'agent_thinking', messageId: 'r3', context: groupContext });
    await waitFor(() => g.pending().length === 1);
    await remove();
    await waitFor(() => g.pending().length === 0, '生成途中的');
    stream.push('还在生成');
    await new Promise(resolve => setTimeout(resolve, 30));
    stream.saving({ ...g.full, id: 'r3' });
    stream.close();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.deepEqual([g.pending(), g.queue.pending.items.size], [[], 0]);
});

test('删掉已恢复的消息或它的话题，中断记录当场少一条并刷新托盘', async t => {
    const root = temp(t), dir = path.join(root, 'stream-runtime'), userData = path.join(root, 'UserData');
    let changes = 0;
    const scopes = ['t1', 't2'].map(topicId => ({ itemType: 'agent', itemId: 'a1', topicId }));
    const reply = { id: 'm', role: 'assistant', content: '一半 应用意外退出，这条回复没有完成' };
    fs.mkdirSync(dir, { recursive: true });
    for (const { topicId } of scopes) {
        fs.mkdirSync(path.join(userData, 'a1', 'topics', topicId), { recursive: true });
        fs.writeFileSync(path.join(userData, 'a1', 'topics', topicId, 'history.json'), JSON.stringify([{ ...reply, id: `m-${topicId}` }]));
    }
    fs.writeFileSync(path.join(dir, 'runs.jsonl'), scopes.map(value => JSON.stringify({ event: 'open', operationId: value.topicId, messageId: `m-${value.topicId}`, ...value, startedAt: 1 })).join('\n'));
    let runtime;
    const queue = new HistoryMutationQueue({ userDataDir: userData, logger: quiet, onHistoryWritten: written => runtime.historyWritten(written) });
    runtime = createStreamRuntime({ settings: { ...ALL, remote: false }, dir, pendingDir: `${userData}.pending`, logger: quiet, historyQueue: queue, onInterruptedChanged: () => changes++ });
    await runtime.recover(queue);
    const count = () => runtime.snapshot().interrupted.length;
    assert.equal(count(), 2);
    await queue.mutate(scopes[0], history => [...history, { id: 'u', role: 'user', content: '继续' }]);
    assert.deepEqual([count(), changes], [2, 0], '别的改动不影响');
    await queue.mutate(scopes[0], () => []);
    assert.deepEqual([count(), changes], [1, 1]);
    runtime.topicDeleted(scopes[1]);
    assert.deepEqual([count(), changes], [0, 2]);
    await runtime.dispose();
    await queue.dispose();
});
