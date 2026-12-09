'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventLedger } = require('../ledger');
const { SmartRouter } = require('../smartRouter');
const { TaskScheduler, TASK_STATUSES } = require('../taskScheduler');

async function makeRouter(status, { jev } = {}) {
  const scheduler = new TaskScheduler();
  const task = scheduler.create({ delegationId: `v314-${Math.random()}`, agent: 'worker', context: { topicId: 'v314-topic' } });
  task.topicId = 'v314-topic';
  task.status = status;
  const routes = [];
  const router = new SmartRouter({
    scheduler,
    routingMode: 'jev',
    jev: jev || (async () => ({ valid: true, decision: { action: 'return_to_worker', targetSeat: 'worker', reasonCode: 'test_route' } })),
    realitySensor: { collect: async () => ({ tests: { executed: true, exitCode: 0 }, git: { available: false } }) },
    blackbox: { append: async () => {} }
  });
  router._route = async (...args) => { routes.push(args); return { routed: true }; };
  return { router, scheduler, task, routes };
}

test('verifyAndSummarizeResult prefers message, strips protocol noise, and preserves APPROVE', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ef-v314-ledger-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const resultPath = path.join(root, 'result.json');
  const roleNoise = `<<<[ROLE_DIVIDE_USER]>>>${'role noise '.repeat(120)}<<<[END_ROLE_DIVIDE_USER]>>>`;
  const toolNoise = `<<<[VCP_TOOL_BATCH_START ts="2026-12-09T15:00:00Z"]>>>${'tool noise '.repeat(80)}<<<[VCP_TOOL_BATCH_END ts="2026-12-09T15:00:01Z"]>>>`;
  const message = `${roleNoise}\n${toolNoise}\n${'审查正文 '.repeat(70)}\n放行判定：APPROVE\nP0:0 | P1:0 | P2:0`;
  await fs.writeFile(resultPath, JSON.stringify({ message, summary: '错误回退字段' }), 'utf8');
  const ledger = new EventLedger({ filePath: path.join(root, 'ledger.json') });
  const result = await ledger.verifyAndSummarizeResult(resultPath, { maxSummaryChars: 400 });
  assert.equal(result.ok, true);
  assert.match(result.summary, /放行判定：APPROVE/);
  assert.match(result.summary, /P0:0 \| P1:0 \| P2:0/);
  assert.doesNotMatch(result.summary, /ROLE_DIVIDE_USER|VCP_TOOL_BATCH_/);
  await fs.writeFile(resultPath, JSON.stringify({ message: roleNoise + toolNoise }), 'utf8');
  const noiseFallback = await ledger.verifyAndSummarizeResult(resultPath, { maxSummaryChars: 400 });
  assert.ok(noiseFallback.summary.length > 0);
});

test('pending final acceptance accepts plain confirmations without routing', async () => {
  for (const reply of ['满意', '没问题', '可以了', '结案', '@诺娃V2 没问题，结案！']) {
    const { router, task, routes } = await makeRouter(TASK_STATUSES.PENDING_FINAL_ACCEPTANCE);
    const result = await router.handleUserReply(reply, { topicId: task.topicId });
    assert.equal(result.status, TASK_STATUSES.CLOSED, reply);
    assert.equal(task.status, TASK_STATUSES.CLOSED, reply);
    assert.equal(routes.length, 0, reply);
  }
});

test('pending final acceptance routes negative and change requests instead of closing', async () => {
  for (const reply of ['不满意', '有问题', '不可以', '不能结案', '没问题，但是请再加一个减法函数']) {
    const { router, task, routes } = await makeRouter(TASK_STATUSES.PENDING_FINAL_ACCEPTANCE);
    const result = await router.handleUserReply(reply, { topicId: task.topicId });
    assert.equal(result.routed, true, reply);
    assert.equal(task.status, TASK_STATUSES.PENDING_FINAL_ACCEPTANCE, reply);
    assert.equal(routes.length, 1, reply);
  }
});

test('plain confirmations do not close non-pending tasks', async () => {
  for (const reply of ['没问题', '可以了']) {
    const { router, task, routes } = await makeRouter(TASK_STATUSES.RUNNING);
    const result = await router.handleUserReply(reply, { topicId: task.topicId });
    assert.equal(result.routed, true, reply);
    assert.equal(task.status, TASK_STATUSES.RUNNING, reply);
    assert.equal(routes.length, 1, reply);
  }
});
