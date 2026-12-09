'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { TaskScheduler } = require('../taskScheduler');
const { SmartRouter } = require('../smartRouter');
const { RsiBlackbox } = require('../rsiBlackbox');
const plugin = require('../index');

test('receipt patches cannot overwrite scheduler identity or status fields', () => {
  const scheduler = new TaskScheduler();
  const task = scheduler.create({ delegationId: 'safe-d', taskId: 'EF-20261208-SAFE', agent: 'worker' });
  assert.equal(scheduler.acceptReceipt('safe-d', task.taskId, 1, { taskId: 'evil', delegationId: 'evil', status: 'FUSED', stepSeq: 99, totalTurns: 999, artifact: 'ok', ['__proto__']: { polluted: true } }), true);
  assert.equal(task.taskId, 'EF-20261208-SAFE'); assert.equal(task.delegationId, 'safe-d'); assert.equal(task.status, 'QUEUED'); assert.equal(task.stepSeq, 1); assert.equal(task.totalTurns, 0); assert.equal(task.artifact, 'ok'); assert.equal({}.polluted, undefined);
});

test('invalid receipts are rejected without any state, queue, blackbox or persistence side effects', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ef-redteam-'));
  const persistence = { filePath: path.join(directory, 'persist.json'), async saveTaskState(v) { await fs.writeFile(this.filePath, JSON.stringify(v)); }, async loadTaskState() { try { return JSON.parse(await fs.readFile(this.filePath, 'utf8')); } catch { return null; } } };
  const scheduler = new TaskScheduler({ persistence }); const task = scheduler.create({ delegationId: 'bound', taskId: 'EF-20261208-ROUTER', agent: 'worker', pipeline: { '审查': 'reviewer' } });
  const blackbox = new RsiBlackbox({ directory }); const router = new SmartRouter({ scheduler, blackbox, routingMode: 'rules' });
  await scheduler.persist();
  const cases = [
    [{ stepSeq: 1, receiptId: 'x' }, 'missing_delegation_id'],
    [{ delegationId: 'bound', receiptId: 'x' }, 'invalid_step_seq'],
    [{ delegationId: 'bound', stepSeq: true, receiptId: 'x' }, 'invalid_step_seq'],
    [{ delegationId: 'bound', stepSeq: '', receiptId: 'x' }, 'invalid_step_seq'],
    [{ delegationId: 'bound', stepSeq: '1', receiptId: 'x' }, 'invalid_step_seq'],
    [{ delegationId: 'bound', stepSeq: 1 }, 'missing_receipt_id'],
    [{ delegationId: 'bound', stepSeq: 1, receiptId: '  ' }, 'missing_receipt_id'],
  ];
  for (const [options, reason] of cases) {
    const before = { status: task.status, stepSeq: task.stepSeq, totalTurns: task.totalTurns, queue: structuredClone(scheduler.queue), persisted: await fs.readFile(persistence.filePath, 'utf8'), blackbox: await fs.readdir(directory) };
    const result = await router.handleReceipt(task.taskId, '[NEXT: 审查]', options);
    assert.deepEqual(result, { accepted: false, reason, taskId: task.taskId, stepSeq: task.stepSeq });
    assert.equal(task.status, before.status); assert.equal(task.stepSeq, before.stepSeq); assert.equal(task.totalTurns, before.totalTurns); assert.deepEqual(scheduler.queue, before.queue);
    assert.equal(await fs.readFile(persistence.filePath, 'utf8'), before.persisted); assert.deepEqual(await fs.readdir(directory), before.blackbox);
  }
});

test('terminal FUSED and CLOSED tasks reject receipts without side effects', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ef-terminal-'));
  const persistPath = path.join(directory, 'persist.json');
  const persistence = { async saveTaskState(v) { await fs.writeFile(persistPath, JSON.stringify(v)); }, async loadTaskState() { try { return JSON.parse(await fs.readFile(persistPath, 'utf8')); } catch { return null; } } };
  const scheduler = new TaskScheduler({ persistence });
  const blackbox = new RsiBlackbox({ directory });
  const router = new SmartRouter({ scheduler, blackbox });
  const task = scheduler.create({ delegationId: 'terminal-d', taskId: 'EF-20261208-TERM', agent: 'worker', pipeline: { '审查': 'reviewer' } });
  await scheduler.persist();
  await router.handleReceipt(task.taskId, 'timeout', { delegationId: task.delegationId, stepSeq: 1, receiptId: 'timeout-1', timeout: true });
  assert.equal(task.status, 'FUSED');
  const blackboxPath = path.join(directory, `blackbox-${new Date().toISOString().slice(0, 10)}.jsonl`);
  const snapshot = async () => ({ status: task.status, stepSeq: task.stepSeq, totalTurns: task.totalTurns, receiptIds: structuredClone(task.receiptIds || []), queue: structuredClone(scheduler.queue), blackbox: await fs.readFile(blackboxPath, 'utf8'), persisted: await fs.readFile(persistPath, 'utf8') });
  const beforeFused = await snapshot();
  const fusedResult = await router.handleReceipt(task.taskId, '[NEXT: 审查]', { delegationId: task.delegationId, stepSeq: task.stepSeq + 1, receiptId: 'after-fuse' });
  assert.deepEqual(fusedResult, { accepted: false, reason: 'task_terminal_state', status: 'FUSED', taskId: task.taskId, stepSeq: beforeFused.stepSeq });
  assert.deepEqual(await snapshot(), beforeFused);

  task.status = 'PENDING_FINAL_ACCEPTANCE';
  await router.acceptTask(task.taskId);
  const beforeClosed = await snapshot();
  const closedResult = await router.handleReceipt(task.taskId, '[NEXT: 审查]', { delegationId: task.delegationId, stepSeq: task.stepSeq + 1, receiptId: 'after-close' });
  assert.deepEqual(closedResult, { accepted: false, reason: 'task_terminal_state', status: 'CLOSED', taskId: task.taskId, stepSeq: beforeClosed.stepSeq });
  assert.deepEqual(await snapshot(), beforeClosed);
});

test('real plugin ledger restart blocks replay of same receiptId', async t => {
  const ledgerPath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'ef-ledger-')), 'ledger.json');
  t.after(() => plugin.shutdown());
  await plugin.init({ ledgerPath });
  const tracked = await plugin.handleCommand('Track', { id: 'real-delegation', topicId: 'topic', taskId: 'EF-20261208-REAL', workerAgent: 'worker', pipeline: { '审查': 'reviewer' } });
  plugin.handleCommand('SetRoutingMode', { routingMode: 'rules' });
  const taskId = tracked.entry.taskId;
  const accepted = await plugin.handleCommand('RouterReceipt', { taskId, text: '[NEXT: 审查]', delegationId: 'real-delegation', stepSeq: 1, receiptId: 'durable-receipt' });
  assert.equal(accepted.toAgent, 'reviewer');
  await plugin.shutdown();
  await plugin.init({ ledgerPath });
  const replay = await plugin.handleCommand('RouterReceipt', { taskId, text: '[PASS]', delegationId: 'real-delegation', stepSeq: 1, receiptId: 'durable-receipt' });
  assert.equal(replay.accepted, false); assert.equal(replay.reason, 'duplicate_receipt');
});

test('receipt ID history is FIFO bounded and still rejects IDs in the window', async () => {
  const scheduler = new TaskScheduler(); const task = scheduler.create({ delegationId: 'bounded', taskId: 'EF-20261208-BOUND', agent: 'worker', pipeline: { '审查': 'reviewer' } });
  const router = new SmartRouter({ scheduler, maxReceiptHistory: 3, routingMode: 'rules' });
  for (let seq = 1; seq <= 5; seq++) await router.handleReceipt(task.taskId, '[NEXT: 审查]', { delegationId: task.delegationId, stepSeq: seq, receiptId: `bounded-${seq}` });
  assert.equal(router.maxReceiptHistory, 3); assert.deepEqual(task.receiptIds, ['bounded-3', 'bounded-4', 'bounded-5']);
  await router.handleReceipt(task.taskId, '[PASS]', { delegationId: task.delegationId, stepSeq: 6, receiptId: 'pass-bounded' });
  assert.equal((await router.handleReceipt(task.taskId, '[PASS]', { delegationId: task.delegationId, stepSeq: 7, receiptId: 'bounded-5' })).reason, 'duplicate_receipt_id');
});
