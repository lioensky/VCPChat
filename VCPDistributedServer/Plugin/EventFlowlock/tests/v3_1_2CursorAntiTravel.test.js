'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const plugin = require('../index');

async function scenario(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ef-v312-cursor-'));
  t.after(async () => { await plugin.shutdown(); await fs.rm(root, { recursive: true, force: true }); });
  const ledgerPath = path.join(root, 'ledger.json');
  const blackboxDirectory = path.join(root, 'blackbox');
  const historyPath = path.join(root, 'history.json');
  const topicId = '_Group_cursor-antitravel';
  const history = [];
  const counts = { dispatchCount: 0, wakes: 0, routes: 0 };
  const writeHistory = () => fs.writeFile(historyPath, JSON.stringify(history));
  const readLedger = async () => JSON.parse(await fs.readFile(ledgerPath, 'utf8'));
  const readRows = async () => {
    const files = await fs.readdir(blackboxDirectory).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const contents = await Promise.all(files.filter(file => file.endsWith('.jsonl')).map(file => fs.readFile(path.join(blackboxDirectory, file), 'utf8')));
    return contents.flatMap(text => text.trim().split('\n').filter(Boolean).map(JSON.parse));
  };
  await writeHistory();
  await plugin.init({
    ledgerPath, blackboxDirectory,
    humanListenerOptions: { topicHistoryResolver: id => id === topicId ? historyPath : null, pollIntervalMs: 60000 },
    wakeTopic: async () => { counts.wakes++; },
    notifyUser: async () => { counts.wakes++; },
    dispatchAgent: async () => ({ delegationId: `aa-delegation-cursor-next-${++counts.dispatchCount}` }),
    realitySensor: { collect: async () => ({ securityFence: { violated: false }, git: { available: false } }) },
    jev: async () => {
      counts.routes++;
      return { valid: true, jevDecisionMs: 1, decision: { action: 'return_to_worker', targetSeat: 'builder', reasonCode: 'human_redirect' } };
    }
  });
  const track = (id, taskId) => plugin.handleCommand('Track', {
    id, taskId, topicId, coordinatorAgent: 'Nova', workerAgent: 'builder',
    pipeline: { worker: 'builder', seats: { builder: 'builder', reviewer: 'TaiYiCR' } }, taskGoal: 'Implement the requested behavior'
  });
  await track('aa-delegation-cursor-old', 'EF-CURSOR-OLD');
  await plugin.pollHumanInterventions();
  await plugin.handleCommand('Untrack', { id: 'aa-delegation-cursor-old' });
  const before = Date.now() - 60000;
  history.push(
    { id: 'idle-chat-1', role: 'user', content: '先聊一下进度', timestamp: before },
    { id: 'idle-chat-2', role: 'user', content: '稍后再开始', timestamp: String(before + 1) },
    { id: 'idle-track-command', role: 'user', content: '@诺娃V2 已重启，开跑...', timestamp: new Date(before + 2).toISOString() }
  );
  await writeHistory();
  const tracked = await track('aa-delegation-cursor-new', 'EF-CURSOR-NEW');
  const task2 = (await readLedger()).taskState.tasks.find(task => task.taskId === tracked.entry.taskId);
  return { history, counts, writeHistory, readLedger, readRows, topicId, task2 };
}

async function assertQuiet(s) {
  assert.deepEqual(s.counts, { dispatchCount: 0, wakes: 0, routes: 0 });
  assert.equal((await s.readRows()).filter(row => row.eventType === 'human_takeover').length, 0);
  const task = (await s.readLedger()).taskState.tasks.find(item => item.taskId === s.task2.taskId);
  assert.equal(task.delegationId, s.task2.delegationId);
  assert.equal(task.status, s.task2.status);
  assert.ok(!['FUSED', 'CLOSED'].includes(task.status));
}

test('v3.1.2 old task ends, idle chat including Track command fast-forwards with zero takeover', async t => {
  const s = await scenario(t);
  // Track itself must persist the baseline before the first poll.
  const cursor = (await s.readLedger()).humanCursors[s.topicId];
  assert.equal(cursor.baselineDone, true);
  for (const message of s.history) assert.ok(cursor.seenIds.includes(message.id));
  await plugin.pollHumanInterventions();
  await assertQuiet(s);
});

test('v3.1.2 delayed old message is blocked by timestamp and silently persisted in seenIds', async t => {
  const s = await scenario(t);
  const delayed = { id: 'delayed-old', role: 'user', content: '这条旧指令延迟落盘', timestamp: s.task2.createdAt - 60000 };
  assert.ok(!(await s.readLedger()).humanCursors[s.topicId].seenIds.includes(delayed.id));
  s.history.push(delayed);
  await s.writeHistory();
  await plugin.pollHumanInterventions();
  await assertQuiet(s);
  assert.ok((await s.readLedger()).humanCursors[s.topicId].seenIds.includes(delayed.id));
  await plugin.pollHumanInterventions();
  await assertQuiet(s);
});

test('v3.1.2 fresh natural language takes over once and rebound ledger inherits Nova coordinator', async t => {
  const s = await scenario(t);
  s.history.push({ id: 'fresh-feedback', role: 'user', content: '请补齐输入为空时的边界处理。', timestamp: Date.now() + 1000 });
  await s.writeHistory();
  await plugin.pollHumanInterventions();
  assert.deepEqual(s.counts, { dispatchCount: 1, wakes: 0, routes: 1 });
  const snapshot = await s.readLedger();
  const entry = snapshot.entries.find(item => item.id === 'aa-delegation-cursor-next-1');
  assert.ok(entry);
  assert.equal(entry.coordinatorAgent, 'Nova');
  assert.equal(entry.taskId, s.task2.taskId);
  assert.equal(snapshot.taskState.tasks.find(item => item.taskId === s.task2.taskId).delegationId, entry.id);
  assert.equal((await s.readRows()).filter(row => row.eventType === 'human_takeover').length, 1);
  await plugin.pollHumanInterventions();
  assert.deepEqual(s.counts, { dispatchCount: 1, wakes: 0, routes: 1 });
  assert.equal((await s.readRows()).filter(row => row.eventType === 'human_takeover').length, 1);
});

test('v3.1.2 repeated Track does not swallow a post-creation human message', async t => {
  const s = await scenario(t);
  const fresh = { id: 'fresh-after-track', role: 'user', content: '请补齐输入为空时的边界处理。', timestamp: Date.now() + 1000 };
  s.history.push(fresh);
  await s.writeHistory();
  await plugin.handleCommand('Track', {
    id: 'aa-delegation-cursor-new', taskId: 'EF-CURSOR-NEW', topicId: s.topicId,
    coordinatorAgent: 'Nova', workerAgent: 'builder',
    pipeline: { worker: 'builder', seats: { builder: 'builder', reviewer: 'TaiYiCR' } },
    taskGoal: 'Implement the requested behavior'
  });
  assert.ok(!(await s.readLedger()).humanCursors[s.topicId].seenIds.includes(fresh.id));
  await plugin.pollHumanInterventions();
  await plugin.pollHumanInterventions();
  assert.deepEqual(s.counts, { dispatchCount: 1, wakes: 0, routes: 1 });
  const snapshot = await s.readLedger();
  const entry = snapshot.entries.find(item => item.id === 'aa-delegation-cursor-next-1');
  assert.ok(entry);
  assert.equal(entry.coordinatorAgent, 'Nova');
  assert.equal(entry.taskId, s.task2.taskId);
  assert.equal(snapshot.taskState.tasks.find(item => item.taskId === s.task2.taskId).delegationId, entry.id);
  assert.equal((await s.readRows()).filter(row => row.eventType === 'human_takeover').length, 1);
});
