'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const plugin = require('../index');

async function setup(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ef-v313-json-wake-'));
  t.after(async () => { await plugin.shutdown(); await fs.rm(root, { recursive: true, force: true }); });
  const ledgerPath = path.join(root, 'ledger.json');
  const appDataDir = path.join(root, 'AppData');
  await fs.mkdir(path.join(appDataDir, 'AgentGroups'), { recursive: true });
  await plugin.init({
    ledgerPath,
    appDataDir,
    routingMode: 'jev',
    notifyUser: options.notifyUser || (async () => {}),
    wakeTopic: options.wakeTopic || (async () => {}),
    dispatchAgent: options.dispatchAgent || (async () => ({ delegationId: `aa-delegation-${Math.random().toString(36).slice(2)}` })),
    realitySensor: { collect: async () => ({ tests: { executed: true, exitCode: 0 }, git: { available: false }, securityFence: { violated: false } }) },
    jev: options.jev || (async () => ({ valid: true, jevDecisionMs: 1, decision: { action: 'complete_notify_human', targetSeat: 'NONE', reasonCode: 'review_passed_complete' } }))
  });
  return { ledgerPath };
}

async function storedTask(ledgerPath, taskId) {
  const ledger = JSON.parse(await fs.readFile(ledgerPath, 'utf8'));
  return ledger.taskState.tasks.find(task => task.taskId === taskId);
}

test('Track parses VCP JSON strings and carries inject_tools through reject, worker, reviewer, acceptance', async t => {
  const notifications = [];
  const wakes = [];
  const dispatches = [];
  let route = 0;
  const { ledgerPath } = await setup(t, {
    notifyUser: async notice => notifications.push(notice),
    wakeTopic: async (...args) => wakes.push(args),
    dispatchAgent: async payload => {
      dispatches.push(payload);
      return { delegationId: `aa-delegation-v313-${dispatches.length}` };
    },
    jev: async () => {
      route++;
      if (route === 1) return { valid: true, decision: { action: 'return_to_worker', targetSeat: 'worker', reasonCode: 'review_rejected' } };
      if (route === 2) return { valid: true, decision: { action: 'dispatch_next_seat', targetSeat: 'reviewer', reasonCode: 'ready_for_review' } };
      return { valid: true, decision: { action: 'complete_notify_human', targetSeat: 'NONE', reasonCode: 'review_passed_complete' } };
    }
  });
  const topicId = 'v313-topic-three-hop';
  const tracked = await plugin.handleCommand('Track', {
    id: 'aa-delegation-v313-start', topicId, coordinatorAgent: 'Nova', workerAgent: 'KerrDS',
    pipeline: JSON.stringify({ worker: 'KerrDS', reviewer: '太易审查', seats: { worker: 'KerrDS', reviewer: '太易审查', KerrDS: 'KerrDS', '太易审查': '太易审查' } }),
    availableSeats: '["KerrDS","太易审查"]', targetFiles: '["add.js","add.test.js"]',
    injectTools: 'FileOperator,PowerShellExecutor', history: '[{"summary":"initial"}]', taskGoal: '修复并审查'
  });
  const taskId = tracked.entry.taskId;
  let task = await storedTask(ledgerPath, taskId);
  assert.equal(typeof task.pipeline, 'object');
  assert.deepEqual(task.context.availableSeats, ['KerrDS', '太易审查']);
  assert.deepEqual(task.targetFiles, ['add.js', 'add.test.js']);
  assert.equal(task.context.injectTools, 'FileOperator,PowerShellExecutor');
  assert.deepEqual(task.context.history, [{ summary: 'initial' }]);

  let result = await plugin.handleCommand('RouterReceipt', { taskId, delegationId: task.delegationId, stepSeq: 1, receiptId: 'v313-receipt-1', fromAgent: '太易审查', text: 'reject and return' });
  assert.equal(result.toAgent, 'KerrDS');
  assert.equal(dispatches.at(-1).agent_name, 'KerrDS');
  assert.equal(dispatches.at(-1).inject_tools, 'FileOperator,PowerShellExecutor');
  task = await storedTask(ledgerPath, taskId);
  result = await plugin.handleCommand('RouterReceipt', { taskId, delegationId: task.delegationId, stepSeq: 2, receiptId: 'v313-receipt-2', fromAgent: 'KerrDS', text: 'tests pass' });
  assert.equal(result.toAgent, '太易审查');
  assert.equal(dispatches.at(-1).agent_name, '太易审查');
  assert.equal(dispatches.at(-1).inject_tools, 'FileOperator,PowerShellExecutor');
  assert.ok(!dispatches.some(payload => /unmapped seat/.test(JSON.stringify(payload))));
  task = await storedTask(ledgerPath, taskId);
  result = await plugin.handleCommand('RouterReceipt', { taskId, delegationId: task.delegationId, stepSeq: 3, receiptId: 'v313-receipt-3', fromAgent: '太易审查', text: 'approved' });
  assert.equal(result.status, 'PENDING_FINAL_ACCEPTANCE');
  assert.equal(notifications.length, 1);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0][0], topicId);
  assert.match(wakes[0][1], /^\[EventFlowlock 待最终验收\]/);
});

test('FUSED transition synchronously notifies and wakes its bound topic', async t => {
  const notifications = [];
  const wakes = [];
  const { ledgerPath } = await setup(t, {
    notifyUser: async notice => notifications.push(notice),
    wakeTopic: async (...args) => wakes.push(args),
    jev: async () => ({ valid: true, decision: { action: 'fuse_escalate_coordinator', targetSeat: 'NONE', reasonCode: 'dispatch_failed' } })
  });
  const topicId = 'v313-topic-fused';
  await plugin.handleCommand('Track', { id: 'aa-delegation-v313-fuse', topicId, workerAgent: 'KerrDS', pipeline: { worker: 'KerrDS', reviewer: 'TaiYi' } });
  const initialLedger = JSON.parse(await fs.readFile(ledgerPath, 'utf8'));
  const task = initialLedger.taskState.tasks[0];
  const taskId = task.taskId;
  const result = await plugin.handleCommand('RouterReceipt', { taskId, delegationId: task.delegationId, stepSeq: task.stepSeq + 1, receiptId: 'v313-fuse-receipt', timeout: true });
  assert.equal(result.status, 'FUSED');
  assert.equal((await storedTask(ledgerPath, taskId)).status, 'FUSED');
  assert.equal(notifications.length, 1);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0][0], topicId);
  assert.match(wakes[0][1], /^\[EventFlowlock 熔断接管\]/);
});

test('wakeTopic failure is isolated: notification and FUSED persistence still succeed', async t => {
  const notifications = [];
  const { ledgerPath } = await setup(t, {
    notifyUser: async notice => notifications.push(notice),
    wakeTopic: async () => { throw new Error('synthetic wake failure'); },
    jev: async () => ({ valid: true, decision: { action: 'fuse_escalate_coordinator', targetSeat: 'NONE', reasonCode: 'dispatch_failed' } })
  });
  await plugin.handleCommand('Track', { id: 'aa-delegation-v313-wake-error', topicId: 'v313-topic-wake-error', workerAgent: 'KerrDS', pipeline: { worker: 'KerrDS', reviewer: 'TaiYi' } });
  const task = JSON.parse(await fs.readFile(ledgerPath, 'utf8')).taskState.tasks[0];
  let result;
  await assert.doesNotReject(async () => {
    result = await plugin.handleCommand('RouterReceipt', { taskId: task.taskId, delegationId: task.delegationId, stepSeq: task.stepSeq + 1, receiptId: 'v313-wake-error-receipt', timeout: true });
  });
  assert.equal(result.status, 'FUSED');
  assert.equal(notifications.length, 1);
  assert.equal((await storedTask(ledgerPath, task.taskId)).status, 'FUSED');
});

test('notification failure is isolated: FUSED still wakes its bound topic and persists', async t => {
  const wakes = [];
  const { ledgerPath } = await setup(t, {
    notifyUser: async () => { throw new Error('notify transport down'); },
    wakeTopic: async (...args) => wakes.push(args),
    jev: async () => ({ valid: true, decision: { action: 'fuse_escalate_coordinator', targetSeat: 'NONE', reasonCode: 'dispatch_failed' } })
  });
  const topicId = 'v313-topic-notify-error';
  await plugin.handleCommand('Track', { id: 'aa-delegation-v313-notify-error', topicId, workerAgent: 'KerrDS', pipeline: { worker: 'KerrDS', reviewer: 'TaiYi' } });
  const task = JSON.parse(await fs.readFile(ledgerPath, 'utf8')).taskState.tasks[0];
  let result;
  await assert.doesNotReject(async () => {
    result = await plugin.handleCommand('RouterReceipt', { taskId: task.taskId, delegationId: task.delegationId, stepSeq: task.stepSeq + 1, receiptId: 'v313-notify-error-receipt', timeout: true });
  });
  assert.equal(result.status, 'FUSED');
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0][0], topicId);
  assert.match(wakes[0][1], /^\[EventFlowlock 熔断接管\]/);
  assert.equal((await storedTask(ledgerPath, task.taskId)).status, 'FUSED');
});
