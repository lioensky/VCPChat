'use strict';

// 终端池实测（真的 pwsh，只在 Windows 上跑）。
// 走 processToolCall 这条 Agent 调用路径：两条不带编号的命令同时跑互不排队；带编号连续调用保留目录和环境变量；
// 一个终端同步超时转后台不影响另一个；后台任务能查询、取消；isLongRunning 立即返回。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const skip = process.platform !== 'win32' ? 'PowerShellExecutor 只在 Windows 上用' : false;

// 侧栏不存在：执行器请求打开侧栏标签会失败，只记一条警告，命令照常执行
const originalLoad = Module._load;
Module._load = function loadWithElectronMock(request, parent, isMain) {
    if (request === 'electron') {
        return {
            ipcMain: { handle() {}, removeHandler() {}, on() {} },
            BrowserWindow: class {},
            clipboard: { writeText() {}, readText: () => '' },
            shell: {},
        };
    }
    return originalLoad.call(this, request, parent, isMain);
};
const executor = skip ? null : require('../VCPDistributedServer/Plugin/PowerShellExecutor/PowerShellExecutor.js');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-pool-live-'));
// 和其他起 pwsh 的测试一起跑时，新 shell 启动要好几秒；同步等待留够，免得探针命令被转后台
const SYNC_WAIT_MS = 15000;

if (executor) {
    executor._configureForTest({
        syncWaitMs: SYNC_WAIT_MS,
        poolMax: 3,
        queueWaitMs: 20000,
        backgroundFile: path.join(tempDir, 'background-tasks.json'),
    });
}

const text = result => result.content.map(item => item.text).join('\n');
const run = (powershell, extra = {}) => executor.processToolCall({ command: 'ExecutePowerShell', powershell, ...extra });
const terminalOf = result => (text(result).match(/^终端 (t\d+)/) || [])[1];
const taskIdOf = result => (text(result).match(/bg-[a-z0-9]+-[0-9a-f]{6}/) || [])[0];

async function waitFor(check, timeout = 20000) {
    const start = Date.now();
    for (;;) {
        const value = await check();
        if (value) return value;
        if (Date.now() - start > timeout) throw new Error('waitFor timed out');
        await new Promise(resolve => setTimeout(resolve, 200));
    }
}

test.after(() => {
    executor?.cleanup();
    Module._load = originalLoad;
    fs.rmSync(tempDir, { recursive: true, force: true });
});

test('two unbound calls run at the same time in different terminals', { skip, timeout: 60000 }, async () => {
    const probe = "$s=[DateTimeOffset]::Now.ToUnixTimeMilliseconds(); Start-Sleep -Milliseconds 2500; "
        + "\"SPAN=$s-$([DateTimeOffset]::Now.ToUnixTimeMilliseconds())-$PID\"";
    const [a, b] = await Promise.all([run(probe), run(probe)]);
    const ids = [terminalOf(a), terminalOf(b)].sort();
    assert.deepEqual(ids, ['t1', 't2'], `${text(a)}\n${text(b)}`);
    const spans = [a, b].map(result => text(result).match(/SPAN=(\d+)-(\d+)-(\d+)/).slice(1).map(Number));
    assert.notEqual(spans[0][2], spans[1][2], 'two separate shells');
    const overlap = Math.min(spans[0][1], spans[1][1]) - Math.max(spans[0][0], spans[1][0]);
    // 排队的话两段睡眠首尾相接，重叠不会大于 0；两个 pwsh 启动快慢不一，只要求明显重叠
    assert.ok(overlap > 500, `the two sleeps overlap in time (overlap ${overlap}ms), so neither queued behind the other`);
});

test('a bound terminal keeps its directory and environment; other terminals do not see them', { skip, timeout: 60000 }, async () => {
    await run("Set-Location -LiteralPath $env:TEMP; $env:VCP_POOL_PROBE = 'kept'", { terminalId: 't1' });
    const back = await run('"PWD=$((Get-Location).Path)|ENV=$env:VCP_POOL_PROBE"', { terminalId: 't1' });
    assert.equal(terminalOf(back), 't1');
    const [, cwd, env] = text(back).match(/PWD=(.*?)\|ENV=(\S*)/);
    assert.equal(fs.realpathSync.native(cwd).toLowerCase(), fs.realpathSync.native(os.tmpdir()).toLowerCase());
    assert.equal(env, 'kept');
    const other = await run('"ENV=[$env:VCP_POOL_PROBE]"', { terminalId: 't2' });
    assert.match(text(other), /ENV=\[\]/);
});

test('a sync timeout moves to the background without blocking another terminal; the task can be queried and cancelled',
    { skip, timeout: 90000 }, async () => {
        const started = Date.now();
        const slow = run("Start-Sleep -Seconds 60; 'late'", { terminalId: 't1' });
        await new Promise(resolve => setTimeout(resolve, 500));
        const quickStart = Date.now();
        const quick = await run("'quick'", { terminalId: 't2' });
        assert.match(text(quick), /quick/);
        assert.ok(Date.now() - quickStart < 4000, 't2 did not wait for the slow command on t1');

        const detached = await slow;
        assert.equal(detached[Symbol.for('vcp.audit.outcome')], 'backgrounded_on_sync_timeout');
        assert.ok(!JSON.stringify(detached).includes('backgrounded_on_sync_timeout'));
        assert.ok(Date.now() - started >= SYNC_WAIT_MS - 200, 'the slow call waited the sync period first');
        const taskId = taskIdOf(detached);
        assert.ok(taskId, text(detached));
        assert.match(text(detached), /没有被终止/);

        await assert.rejects(run("'blocked'", { terminalId: 't1' }), /后台任务/);
        const elsewhere = await run("'elsewhere'");
        assert.notEqual(terminalOf(elsewhere), 't1', 'unbound calls avoid the busy terminal');

        const status = text(await executor.processToolCall({ command: 'QueryBackgroundTask', taskId }));
        assert.match(status, /运行中/);
        const listed = text(await executor.processToolCall({ command: 'ListTerminals' }));
        assert.match(listed, new RegExp(`t1 · 后台任务[\\s\\S]*${taskId}`));

        text(await executor.processToolCall({ command: 'CancelBackgroundTask', taskId }));
        await waitFor(async () => /已取消/.test(text(await executor.processToolCall({ command: 'QueryBackgroundTask', taskId }))));
        const again = await run("'again'", { terminalId: 't1' });
        assert.match(text(again), /again/, 't1 is usable once the task is cancelled');
    });

test('isLongRunning returns a task id at once and the result can be read later', { skip, timeout: 60000 }, async () => {
    const started = Date.now();
    const immediate = await run("Start-Sleep -Milliseconds 1500; 'bg-finished'", { isLongRunning: true });
    assert.ok(Date.now() - started < 1500, 'returned before the command finished');
    assert.equal(immediate[Symbol.for('vcp.audit.outcome')], 'backgrounded_explicit');
    const taskId = taskIdOf(immediate);
    assert.ok(taskId);
    const done = await waitFor(async () => {
        const body = text(await executor.processToolCall({ command: 'QueryBackgroundTask', taskId }));
        return /已完成/.test(body) && body;
    });
    assert.match(done, /bg-finished/);
    const list = text(await executor.processToolCall({ command: 'ListBackgroundTasks' }));
    assert.ok(list.includes(taskId));
});

test('interrupting one terminal leaves the others alone', { skip, timeout: 60000 }, async () => {
    const slow = run("Start-Sleep -Seconds 30; 'not reached'", { terminalId: 't2' });
    await new Promise(resolve => setTimeout(resolve, 1000));
    const interrupted = text(await executor.processToolCall({ command: 'InterruptPowerShell', terminalId: 't2' }));
    assert.match(interrupted, /终端 t2/);
    await assert.rejects(slow, /interrupt/);
    const neighbour = await run("'still fine'", { terminalId: 't1' });
    assert.match(text(neighbour), /still fine/);
    const after = await waitFor(async () => {
        try {
            return await run("'t2 back'", { terminalId: 't2' });
        } catch (error) {
            return null;
        }
    });
    assert.match(text(after), /t2 back/);
});

test('interrupting a call stops the commands after the current one', { skip, timeout: 60000 }, async () => {
    const marker = path.join(tempDir, 'chain-marker.txt');
    const call = executor.processToolCall({
        command: 'ExecutePowerShell', terminalId: 't1',
        powershell: 'Start-Sleep -Seconds 20', powershell1: `Set-Content -LiteralPath '${marker}' -Value reached`,
    });
    call.catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 1500));
    await executor.processToolCall({ command: 'InterruptPowerShell', terminalId: 't1' });
    await assert.rejects(call, /interrupt/);
    const after = await waitFor(async () => {
        try { return await run("'t1 back'", { terminalId: 't1' }); } catch (_error) { return null; }
    });
    assert.match(text(after), /t1 back/);
    assert.equal(fs.existsSync(marker), false, 'the second command did not run');
    const list = text(await executor.processToolCall({ command: 'ListBackgroundTasks' }));
    assert.match(list, /已取消[^\n]*Start-Sleep -Seconds 20/);
});

test('an interrupt without a terminal id reaches the one blocked call', { skip, timeout: 60000 }, async () => {
    const call = run("Start-Sleep -Seconds 20; 'not reached'");
    call.catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 1500));
    const reply = text(await executor.processToolCall({ command: 'InterruptPowerShell' }));
    assert.match(reply, /已向终端 t\d+ 发送 Ctrl\+C/);
    await assert.rejects(call, /interrupt/);
});
