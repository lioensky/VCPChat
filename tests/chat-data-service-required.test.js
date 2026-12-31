'use strict';

// 聊天核心是必需的服务：崩溃后一直按退避重启，版本不符停下并写明原因，用户可重试。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const realClient = require('../modules/services/chatDataService/client');

// 握手里的能力清单取自 Rust 源码里的那一份：应用要的每一项，现在的核心都得给得出。
const CAPABILITIES = [...fs.readFileSync(path.join(__dirname, '../rust_chat_data_service/src/core/mod.rs'), 'utf8')
    .match(/pub const CAPABILITIES: &\[&str\] = &\[([\s\S]*?)\];/)[1].matchAll(/^\s*"([^"]+)",/gm)].map(match => match[1]);

const source = fs.readFileSync(
    path.join(__dirname, '../modules/services/chatDataService/lifecycle.js'), 'utf8'
);

function fixture(options = {}) {
    const children = [];
    const module = { exports: {} };
    vm.runInNewContext(source, {
        module,
        require(name) {
            if (name === 'child_process') return {
                spawn() {
                    const child = new EventEmitter();
                    child.stdout = new PassThrough();
                    child.stderr = new PassThrough();
                    child.killed = false;
                    child.kill = () => {
                        if (child.killed) return true;
                        child.killed = true;
                        queueMicrotask(() => child.emit('exit', null, 'SIGTERM'));
                        return true;
                    };
                    child.ready = fields => child.stdout.write(`${JSON.stringify({
                        type: 'ready', protocolVersion: 3, schemaVersion: 5,
                        port: 12345, authToken: 'test-only', viewToken: 'view-only', instanceId: 'fixture',
                        capabilities: CAPABILITIES, ...fields
                    })}\n`);
                    child.crash = () => child.emit('exit', 1, null);
                    children.push(child);
                    options.onSpawn?.(child, children.length);
                    return child;
                }
            };
            if (name === './client') return {
                ...realClient,
                ChatDataServiceClient: class {
                    async health() {}
                    async chat(...args) { return options.chat ? options.chat(...args) : { ok: true, waiting: [] }; }
                }
            };
            return require(name);
        },
        process, console, __dirname, setTimeout, clearTimeout, Date
    });
    const lifecycle = new module.exports.ChatDataServiceLifecycle({
        appDataPath: '/fixture',
        binaryPath: process.execPath,
        startupTimeoutMs: 500,
        restartBaseMs: 2,
        restartCapMs: 16,
        logger: { info() {}, error() {}, warn() {} },
    });
    const states = [];
    lifecycle.on('state', state => states.push(state));
    const delays = [];
    lifecycle.on('restart-scheduled', item => delays.push(item.delayMs));
    return {
        lifecycle, children, states, delays,
        cleanup() {
            lifecycle.stopping = true;
            lifecycle.stopped = true;
            clearTimeout(lifecycle.stabilityTimer);
            clearTimeout(lifecycle.restartTimer);
        },
    };
}

const until = async (check, label) => {
    for (let i = 0; i < 400; i++) {
        if (check()) return;
        await delay(5);
    }
    assert.fail(`等待超时：${label}`);
};

test('连续崩溃不会永久放弃：一直重启，间隔翻倍后封顶', async t => {
    const f = fixture({ onSpawn: child => queueMicrotask(() => child.crash()) });
    t.after(() => f.cleanup());
    await assert.rejects(f.lifecycle.start(), { code: 'EARLY_EXIT' });
    await until(() => f.children.length >= 8, '第 8 次启动');
    assert.equal(f.lifecycle.blocked, null);
    assert.deepEqual(f.delays.slice(0, 7), [2, 4, 8, 16, 16, 16, 16]);
    assert.equal(f.lifecycle.state.status, 'restarting');
    assert.equal(f.lifecycle.state.message, '聊天核心未运行，正在重新启动');
});

test('等下一次重启期间调用 start() 不会绕过退避另起进程', async t => {
    const f = fixture({ onSpawn: child => queueMicrotask(() => child.crash()) });
    f.lifecycle.restartBaseMs = 10_000;
    f.lifecycle.restartCapMs = 10_000;
    t.after(() => f.cleanup());
    await assert.rejects(f.lifecycle.start(), { code: 'EARLY_EXIT' });
    assert.notEqual(f.lifecycle.restartTimer, null);
    for (let i = 0; i < 5; i++) await assert.rejects(f.lifecycle.start(), { code: 'EARLY_EXIT' });
    assert.equal(f.children.length, 1);
    assert.ok(f.lifecycle.state.retryAt > Date.now());
});

test('运行中退出后自行恢复，现状依次为 就绪 → 重新启动 → 就绪', async t => {
    const f = fixture({ onSpawn: child => queueMicrotask(() => child.ready()) });
    t.after(() => f.cleanup());
    const first = await f.lifecycle.start();
    assert.ok(first);
    f.children[0].crash();
    assert.equal(f.lifecycle.client, null);
    assert.equal(f.lifecycle.state.status, 'restarting');
    await until(() => f.lifecycle.isReady, '恢复就绪');
    assert.equal(f.children.length, 2);
    assert.notEqual(f.lifecycle.client, first);
    assert.deepEqual(f.states.map(state => state.status).filter((status, at, all) => status !== all[at - 1]),
        ['ready', 'restarting', 'ready']);
});

test('程序版本不符：停下并写明原因，不循环；重试后可恢复', async t => {
    let mismatch = true;
    const f = fixture({
        onSpawn: child => queueMicrotask(() => child.ready(mismatch ? { protocolVersion: 2 } : {})),
    });
    t.after(() => f.cleanup());
    await assert.rejects(f.lifecycle.start(), { code: 'PROTOCOL_MISMATCH' });
    await delay(40);
    assert.equal(f.children.length, 1);
    assert.equal(f.lifecycle.restartTimer, null);
    assert.equal(f.lifecycle.state.status, 'blocked');
    assert.equal(f.lifecycle.state.code, 'PROTOCOL_MISMATCH');
    assert.match(f.lifecycle.state.message, /版本不一致/);
    // 停着的时候 start() 立即给出原因，不再起进程
    await assert.rejects(f.lifecycle.start(), { code: 'PROTOCOL_MISMATCH' });
    assert.equal(f.children.length, 1);

    mismatch = false;
    assert.ok(await f.lifecycle.retry());
    assert.equal(f.children.length, 2);
    assert.equal(f.lifecycle.state.status, 'ready');
    assert.equal(f.lifecycle.blocked, null);
});

test('协议号相同却没有聊天核心的旧程序（握手里没有只读令牌）：不当作就绪，停下并写明原因', async t => {
    let old = true;
    const f = fixture({
        onSpawn: child => queueMicrotask(() => child.ready(old ? { viewToken: undefined } : {})),
    });
    t.after(() => f.cleanup());
    await assert.rejects(f.lifecycle.start(), { code: 'CORE_INCOMPATIBLE' });
    await delay(40);
    assert.equal(f.children.length, 1, '重启也是同一个程序，不循环');
    assert.equal(f.lifecycle.state.status, 'blocked');
    assert.equal(f.lifecycle.state.code, 'CORE_INCOMPATIBLE');
    assert.match(f.lifecycle.state.message, /缺少本应用需要的功能/);
    assert.equal(f.lifecycle.client, null);

    old = false;
    assert.ok(await f.lifecycle.retry());
    assert.equal(f.lifecycle.state.status, 'ready');
});

test('握手里的能力清单缺了应用要用的一项：停下说明，不去试探路由；清单齐全才就绪', async t => {
    const { REQUIRED_CAPABILITIES } = require('../modules/services/chatDataService/lifecycle');
    assert.ok(REQUIRED_CAPABILITIES.length > 0);
    for (const name of REQUIRED_CAPABILITIES) assert.ok(CAPABILITIES.includes(name), `核心的清单里没有 ${name}`);
    const asked = [];
    let offered;
    const f = fixture({
        onSpawn: child => queueMicrotask(() => child.ready({ capabilities: offered })),
        chat: (...args) => { asked.push(args); return { ok: true, waiting: [] }; },
    });
    t.after(() => f.cleanup());
    // 旧程序：没有清单，或清单里少一项
    for (const old of [undefined, 'view', CAPABILITIES.filter(name => name !== 'stop.round')]) {
        offered = old;
        await assert.rejects(f.lifecycle.retry(), { code: 'CORE_INCOMPATIBLE' });
        assert.equal(f.lifecycle.state.status, 'blocked');
        assert.match(f.lifecycle.state.message, /缺少本应用需要的功能/);
        assert.equal(f.lifecycle.restartTimer, null);
        assert.equal(f.lifecycle.client, null);
    }
    assert.match(f.lifecycle.lastStartError.message, /stop\.round/, '日志里写明缺的是哪一项');
    // 核心会的比应用要的多：照常就绪
    offered = [...CAPABILITIES, 'something.newer'];
    assert.ok(await f.lifecycle.retry());
    assert.equal(f.lifecycle.state.status, 'ready');
    assert.deepEqual(asked, [], '就绪与否只看握手，不发试探请求');
});

test('找不到程序：同样停下说明，不排重启', async t => {
    const f = fixture();
    f.lifecycle.binaryPath = path.join(__dirname, 'no-such-binary');
    t.after(() => f.cleanup());
    await assert.rejects(f.lifecycle.start(), { code: 'BINARY_NOT_FOUND' });
    assert.equal(f.lifecycle.state.status, 'blocked');
    assert.match(f.lifecycle.state.message, /未找到聊天核心程序/);
    assert.equal(f.lifecycle.restartTimer, null);
});
