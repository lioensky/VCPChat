'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { TaskScheduler, TASK_STATUSES } = require('../taskScheduler');
test('cancel voids TaskID, unbinds delegation, and a retry gets a fresh ID', () => {
  const scheduler = new TaskScheduler();
  const old = scheduler.create({ delegationId: 'd1', agent: 'worker', taskId: 'EF-20261208-OLD' });
  assert.equal(scheduler.cancel(old.taskId), true);
  assert.equal(old.voided, true);
  assert.equal(scheduler.delegations.has('d1'), false);
  assert.throws(() => scheduler.create({ delegationId: 'd2', agent: 'worker', taskId: old.taskId }), /Cannot reuse/);
  const fresh = scheduler.create({ delegationId: 'd1', agent: 'worker' });
  assert.notEqual(fresh.taskId, old.taskId);
  assert.match(fresh.taskId, /^EF-\d{8}-[A-F0-9]{8}$/);
});
test('active delegation is idempotent; terminal binding is replaced; rounds default and override', () => {
  const scheduler = new TaskScheduler();
  const task = scheduler.create({ delegationId: 'd', agent: 'worker' });
  assert.equal(scheduler.create({ delegationId: 'd', agent: 'worker' }), task);
  assert.equal(task.maxRounds, 5);
  scheduler.cancel(task.taskId, TASK_STATUSES.FUSED);
  const fresh = scheduler.create({ delegationId: 'd', agent: 'worker', maxRounds: 2 });
  assert.notEqual(fresh.taskId, task.taskId);
  assert.equal(fresh.maxRounds, 2);
});
test('voided identifiers survive persistence restore', async () => {
  let saved;
  const persistence = { saveTaskState: async value => { saved = structuredClone(value); }, loadTaskState: async () => saved };
  const a = new TaskScheduler({ persistence });
  const task = a.create({ delegationId: 'd', agent: 'worker' });
  a.cancel(task.taskId); await a.persist();
  const b = new TaskScheduler({ persistence }); await b.restore();
  assert.ok(b.voidedTaskIds.has(task.taskId));
  assert.throws(() => b.create({ delegationId: 'new', agent: 'worker', taskId: task.taskId }), /Cannot reuse/);
  const replacement = b.create({ delegationId: 'd', agent: 'worker' });
  assert.notEqual(replacement.taskId, task.taskId);
});
test('terminal explicit task IDs are rejected', () => {
  const scheduler = new TaskScheduler();
  const task = scheduler.create({ delegationId: 'x', agent: 'worker', taskId: 'EF-20261208-TERM' });
  task.status = TASK_STATUSES.CLOSED;
  assert.throws(() => scheduler.create({ delegationId: 'y', agent: 'worker', taskId: task.taskId }), /Cannot reuse/);
});
