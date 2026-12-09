'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const { execFileSync } = require('node:child_process');
const plugin = require('../index');

test('v3.1 host wiring persists router receipt, rebinds next delegation, and baselines history', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ef-v31-host-'));
  t.after(async () => { await plugin.shutdown(); await fs.rm(root, { recursive: true, force: true }); });
  const workDir = path.join(root, 'repo');
  await fs.mkdir(workDir);
  execFileSync('git', ['init'], { cwd: workDir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'host@example.test'], { cwd: workDir });
  execFileSync('git', ['config', 'user.name', 'HostTest'], { cwd: workDir });
  await fs.writeFile(path.join(workDir, 'app.js'), 'const original = true;\n');
  execFileSync('git', ['add', 'app.js'], { cwd: workDir });
  execFileSync('git', ['commit', '-m', 'base'], { cwd: workDir });
  const topicId = 'topic-human-v31';
  const historyPath = path.join(root, 'owner', 'topics', topicId, 'history.json');
  await fs.mkdir(path.dirname(historyPath), { recursive: true });
  await fs.writeFile(historyPath, JSON.stringify([{ role: 'user', content: 'old instruction', timestamp: 1 }]));
  let wakes = 0;
  const dispatched = [];
  let routeCalls = 0;
  const pipeline = { worker: 'builder', seats: { builder: 'builder', reviewer: 'TaiYiCR' } };
  await plugin.init({
    ledgerPath: path.join(root, 'ledger.json'), blackboxDirectory: path.join(root, 'ledger'), wakeTopic: async () => { wakes++; }, notifyUser: async () => {},
    humanListenerOptions: { userDataDir: root, pollIntervalMs: 60000 },
    dispatchAgent: async payload => { dispatched.push(payload); return { delegationId: `aa-delegation-next-${dispatched.length}` }; },
    realitySensor: { collect: async ({ workDir: dir, testCommand }) => {
      const { collectRealitySnapshot } = require('../realitySensor');
      return collectRealitySnapshot({ workDir: dir, testCommand });
    } },
    jev: async ({ realitySnapshot, humanIntervention }) => {
      routeCalls++;
      if (!humanIntervention) {
        assert.equal(typeof realitySnapshot.tests.exitCode, 'number');
        assert.ok(realitySnapshot.git.diff.insertions > 0);
      }
      return { valid: true, jevDecisionMs: 13, decision: { action: 'return_to_worker', targetSeat: humanIntervention ? 'builder' : 'builder', reasonCode: humanIntervention ? 'human_redirect' : 'tests_failed_return' } };
    }
  });
  const tracked = await plugin.handleCommand('Track', { id: 'aa-delegation-first', topicId, taskId: 'EF-20261208-HOST31', workerAgent: 'builder', workDir, targetFiles: ['app.js'], pipeline, taskGoal: 'Fix app behavior', testCommand: `node -e "process.exit(1)"` });
  const taskId = tracked.entry.taskId;
  let publishEvent;
  plugin.registerAdapter({ onEvent(fn) { publishEvent = fn; return () => {}; } });
  await fs.writeFile(path.join(workDir, 'app.js'), 'const fixed = true;\n');
  await publishEvent({ source: 'AgentAssistant', delegationId: 'aa-delegation-first', status: 'completed', payload: 'Implementation delivered', eventId: 'host-receipt-1' });
  assert.equal(wakes, 0, 'terminal worker completion must not wake coordinator directly');
  assert.equal(dispatched.length, 1);
  assert.doesNotMatch(dispatched[0].prompt, /\[(?:NEXT|PASS|REJECT)\b/i);
  let snapshot = JSON.parse(await fs.readFile(path.join(root, 'ledger.json'), 'utf8'));
  assert.equal(snapshot.entries.find(e => e.id === 'aa-delegation-first').routerHandled, true);
  assert.equal(snapshot.entries.find(e => e.id === 'aa-delegation-next-1').taskId, taskId);
  assert.equal(snapshot.taskState.tasks.find(x => x.taskId === taskId).delegationId, 'aa-delegation-next-1');

  const poll = plugin.pollHumanInterventions;
  await poll(); // baseline: the old message is ignored
  await fs.writeFile(historyPath, JSON.stringify([
    { role: 'user', content: 'old instruction', timestamp: 1 },
    { role: 'assistant', content: 'assistant noise', timestamp: 2 },
    { role: 'user', content: 'Please adjust the boundary handling naturally.', timestamp: Date.now() + 1000 }
  ]));
  await poll();
  await poll();
  assert.equal(routeCalls, 2, 'one worker receipt and one new human instruction');
  assert.equal(dispatched.length, 2, 'human intervention should dispatch one follow-up');
  snapshot = JSON.parse(await fs.readFile(path.join(root, 'ledger.json'), 'utf8'));
  assert.equal(snapshot.humanCursors[topicId].baselineDone, true);
  assert.equal(snapshot.humanCursors[topicId].seenIds.length, 3);
  const rows = (await fs.readFile(path.join(root, 'ledger', `blackbox-${new Date().toISOString().slice(0, 10)}.jsonl`), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(rows.some(row => row.eventType === 'human_takeover' && typeof row.jevDecisionMs === 'number'));
  assert.ok(rows.every(row => typeof row.jevDecisionMs === 'number'));
});

test('v3.1 dispatch failure fuses task and wakes coordinator', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ef-v31-fuse-'));
  t.after(async () => { await plugin.shutdown(); await fs.rm(root, { recursive: true, force: true }); });
  let wakes = 0;
  let coordinatorNotices = 0;
  await plugin.init({ ledgerPath: path.join(root, 'ledger.json'), blackboxDirectory: path.join(root, 'ledger'), wakeTopic: async () => { wakes++; }, notifyUser: async () => { coordinatorNotices++; }, dispatchAgent: async () => { throw new Error('transport unavailable'); }, jev: async () => ({ valid: true, jevDecisionMs: 2, decision: { action: 'return_to_worker', targetSeat: 'builder', reasonCode: 'tests_failed_return' } }), realitySensor: { collect: async () => ({ securityFence: { violated: false }, tests: { executed: true, exitCode: 1, errorStack: 'fixture failure stack' }, git: { available: false } }) } });
  const tracked = await plugin.handleCommand('Track', { id: 'aa-delegation-fail', topicId: 'topic-fuse', taskId: 'EF-20261208-FUSE31', workerAgent: 'builder', pipeline: { worker: 'builder' } });
  let emit;
  plugin.registerAdapter({ onEvent(fn) { emit = fn; return () => {}; } });
  await emit({ source: 'AgentAssistant', delegationId: 'aa-delegation-fail', status: 'completed', payload: 'failed test output' });
  const snapshot = JSON.parse(await fs.readFile(path.join(root, 'ledger.json'), 'utf8'));
  assert.equal(snapshot.taskState.tasks.find(x => x.taskId === tracked.entry.taskId).status, 'FUSED');
  assert.equal(coordinatorNotices, 1);
});
