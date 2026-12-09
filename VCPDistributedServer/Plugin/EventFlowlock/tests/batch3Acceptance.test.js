'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const { TaskScheduler, TASK_STATUSES } = require('../taskScheduler');
const { SmartRouter } = require('../smartRouter');
const { RsiBlackbox } = require('../rsiBlackbox');

async function fixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'eventflowlock-b3-'));
  const scheduler = new TaskScheduler({ defaultSeatLimit: 1 });
  const blackbox = new RsiBlackbox({ directory });
  const router = new SmartRouter({ scheduler, blackbox, routingMode: 'rules' });
  return { directory, scheduler, blackbox, router };
}

test('Batch3 acceptance: five concurrent tasks remain isolated and overlapping files serialize', async () => {
  const { scheduler } = await fixture();
  const tasks = Array.from({ length: 5 }, (_, i) => scheduler.create({
    delegationId: `b3-concurrent-${i}`, taskId: `EF-20261208-B3${i}`,
    agent: 'KerrDS', context: { workerAgent: 'KerrDS', payload: `need-${i}`, history: [] },
    pipeline: { worker: 'KerrDS', seats: { 审查: '太易审查' } },
    workDir: i < 2 ? '/tmp/shared-work' : `/tmp/work-${i}`,
    targetFiles: i < 2 ? ['/tmp/shared-work/out.js'] : [`/tmp/work-${i}/out.js`]
  }));
  const execution = [];
  while (scheduler.queue.length || scheduler.activeTasks.size) {
    const started = scheduler.dispatch();
    assert.ok(started.length, 'queue must make progress without timeout');
    for (const task of started) {
      const originalDispatch = scheduler.dispatch.bind(scheduler);
      scheduler.dispatch = () => [];
      try {
        await scheduler.run(task.taskId, async current => {
          execution.push({ taskId: current.taskId, payload: current.context.payload });
          await new Promise(resolve => setTimeout(resolve, 3));
          current.context.artifact = `artifact:${current.taskId}:${current.context.payload}`;
          current.status = TASK_STATUSES.CLOSED;
        });
      } finally { scheduler.dispatch = originalDispatch; }
    }
  }
  assert.equal(execution.length, 5);
  assert.equal(new Set(execution.map(x => x.taskId)).size, 5);
  for (const task of tasks) assert.equal(task.context.artifact, `artifact:${task.taskId}:${task.context.payload}`);
  const sharedOrder = execution.filter(x => ['EF-20261208-B30', 'EF-20261208-B31'].includes(x.taskId)).map(x => x.taskId);
  assert.deepEqual(sharedOrder, ['EF-20261208-B30', 'EF-20261208-B31']);
});

test('Batch3 acceptance: user rejection rework, second review, natural-language escalation and explicit close', async () => {
  const { scheduler, router } = await fixture();
  let wakes = 0;
  router.wakeCoordinator = async () => { wakes++; };
  const task = scheduler.create({ delegationId: 'b3-review', taskId: 'EF-20261208-B3REVIEW', agent: 'KerrDS', context: { workerAgent: 'KerrDS', history: [] }, pipeline: { worker: 'KerrDS', seats: { 审查: '太易审查' } } });
  await router.handleReceipt(task.taskId, 'implementation [NEXT: 审查]', { fromAgent: 'KerrDS', delegationId: task.delegationId, stepSeq: 1, receiptId: 'b3-review-1' });
  await router.handleReceipt(task.taskId, '[PASS]', { fromAgent: '太易审查', delegationId: task.delegationId, stepSeq: 2, receiptId: 'b3-review-2' });
  assert.equal(task.status, TASK_STATUSES.PENDING_FINAL_ACCEPTANCE);
  assert.equal(scheduler.tasks.get(task.taskId), task);
  assert.match(task.context.history[0].artifact, /implementation/);
  const direct = await router.handleUserReply(`[REJECT: ${task.taskId}] 按钮颜色不对，优化导出速度`);
  assert.equal(direct.wakeCoordinator, false);
  assert.equal(wakes, 0);
  assert.equal(task.status, TASK_STATUSES.QUEUED);
  assert.equal(task.agent, 'KerrDS');
  assert.equal(task.context.history.at(-1).note, '按钮颜色不对，优化导出速度');
  await router.handleReceipt(task.taskId, 'reworked [NEXT: 审查]', { fromAgent: 'KerrDS', delegationId: task.delegationId, stepSeq: 4, receiptId: 'b3-review-3' });
  await router.handleReceipt(task.taskId, '[PASS]', { fromAgent: '太易审查', delegationId: task.delegationId, stepSeq: 5, receiptId: 'b3-review-4' });
  assert.equal(task.status, TASK_STATUSES.PENDING_FINAL_ACCEPTANCE);
  assert.equal((await router.handleUserReply('帮我把刚才那个导出速度再调快点')).wakeCoordinator, true);
  assert.equal(wakes, 0, 'unstructured reply requests coordinator routing, does not invoke it inside router');
  await router.acceptTask(task.taskId);
  assert.equal(task.status, TASK_STATUSES.CLOSED);
  assert.equal(scheduler.activeTasks.has(task.taskId), false);
  assert.equal(scheduler.activeResources.size, 0);
});

test('Batch3 acceptance: every JSONL row parses and all six telemetry dimensions are present', async () => {
  const { directory, scheduler, router } = await fixture();
  const task = scheduler.create({ delegationId: 'b3-jsonl', taskId: 'EF-20261208-B3JSON', agent: 'KerrDS', taskType: 'acceptance', context: { workerAgent: 'KerrDS', history: [] }, pipeline: { worker: 'KerrDS', seats: { 审查: '太易审查' } } });
  await router.handleReceipt(task.taskId, '[NEXT: 审查]', { fromAgent: 'KerrDS', delegationId: task.delegationId, stepSeq: 1, receiptId: 'b3-json-1' });
  await router.handleReceipt(task.taskId, '[PASS]', { fromAgent: '太易审查', delegationId: task.delegationId, stepSeq: 2, receiptId: 'b3-json-2' });
  await router.handleUserReply(`[REJECT: ${task.taskId}] fix`);
  await router.handleReceipt(task.taskId, '[NEXT: 审查]', { fromAgent: 'KerrDS', delegationId: task.delegationId, stepSeq: 4, receiptId: 'b3-json-3' });
  await router.handleReceipt(task.taskId, '[PASS]', { fromAgent: '太易审查', delegationId: task.delegationId, stepSeq: 5, receiptId: 'b3-json-4' });
  await router.acceptTask(task.taskId);
  const file = path.join(directory, `blackbox-${new Date().toISOString().slice(0, 10)}.jsonl`);
  const raw = await fs.readFile(file, 'utf8');
  assert.ok(raw.length > 0);
  const rows = raw.trimEnd().split('\n').map(line => { assert.ok(line.trim()); return JSON.parse(line); });
  const groups = [
    ['taskId','taskType','createdAt','timestamp'],
    ['stepSeq','fromAgent','toAgent','eventType','stateTag','status'],
    ['queueMs','executionMs','totalElapsedMs','timedOut','retryCount'],
    ['rejectRound','rejectReason','fused','fuseReason'],
    ['totalTurns'],
    ['firstPassReview','userRejected','userRejectNote','finalOutcome']
  ];
  for (const row of rows) for (const key of groups.flat()) assert.ok(Object.hasOwn(row, key), `${key} missing`);
  assert.equal(task.totalTurns, 5);
  assert.deepEqual(rows.map(row => row.totalTurns), [1, 2, 3, 4, 5, 5]);
  assert.equal(rows.at(-1).finalOutcome, 'accepted');
});
