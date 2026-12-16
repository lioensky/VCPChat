'use strict';

// 后台任务记录（backgroundTaskStore.js）：原子落盘、重启后标记丢失、条数上限与保留期。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBackgroundTaskStore } = require('../VCPDistributedServer/Plugin/PowerShellExecutor/backgroundTaskStore');

function tempFile() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-bg-tasks-'));
    return { dir, file: path.join(dir, 'nested', 'background-tasks.json') };
}

test('tasks persist atomically and survive a reload; running ones come back as lost', () => {
    const { dir, file } = tempFile();
    try {
        const store = createBackgroundTaskStore({ file });
        const done = store.create({ terminalId: 't1', command: 'echo done', mode: 'timeout' });
        store.update(done.taskId, { status: 'completed' });
        store.setOutput(done.taskId, 'x'.repeat(40000) + 'END');
        const running = store.create({ terminalId: 't2', command: 'Start-Sleep 600', mode: 'long-running' });
        store.flush();
        assert.deepEqual(fs.readdirSync(path.dirname(file)), ['background-tasks.json'], 'no temp file is left behind');

        const reloaded = createBackgroundTaskStore({ file });
        reloaded.load();
        const back = reloaded.get(done.taskId);
        assert.equal(back.status, 'completed');
        assert.ok(back.output.endsWith('END'));
        assert.ok(back.output.length <= 16 * 1024, 'only the tail of the output is persisted');
        const lost = reloaded.get(running.taskId);
        assert.equal(lost.status, 'lost');
        assert.ok(lost.endedAt);
        assert.match(lost.note, /重启/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('the count cap drops the oldest finished tasks and never a running one', () => {
    let clock = 1000;
    const store = createBackgroundTaskStore({ maxTasks: 3, now: () => clock });
    const running = store.create({ terminalId: 't1', command: 'long', mode: 'long-running' });
    const finished = [];
    for (let i = 0; i < 4; i += 1) {
        clock += 10;
        const task = store.create({ terminalId: 't2', command: `job ${i}`, mode: 'timeout' });
        store.update(task.taskId, { status: 'completed' });
        finished.push(task.taskId);
    }
    const ids = store.list().map(task => task.taskId);
    assert.equal(ids.length, 3);
    assert.ok(ids.includes(running.taskId), 'a running task is kept');
    assert.ok(ids.includes(finished[3]) && ids.includes(finished[2]));
    assert.ok(!ids.includes(finished[0]));
});

test('finished tasks expire after the retention period', () => {
    let clock = 1000;
    const store = createBackgroundTaskStore({ retentionMs: 5000, now: () => clock });
    const old = store.create({ terminalId: 't1', command: 'old', mode: 'timeout' });
    store.update(old.taskId, { status: 'failed' });
    const live = store.create({ terminalId: 't1', command: 'live', mode: 'timeout' });
    clock += 6000;
    store.prune();
    assert.equal(store.get(old.taskId), null);
    assert.ok(store.get(live.taskId), 'running tasks do not expire');
});
