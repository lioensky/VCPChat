'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveBridgeConfig } = require('../vcpToolBridgeClient');

test('VCPToolBridge config normalizes legacy backend URL and keeps explicit websocket endpoint', () => {
  const normalized = resolveBridgeConfig({ mainServerUrl: 'https://localhost:6005/VCPlog/legacy', vcpKey: 'unit-test-key' });
  assert.equal(normalized.wsUrl, 'wss://localhost:6005/vcp-distributed-server/VCP_Key=unit-test-key');
  const explicit = resolveBridgeConfig({ wsUrl: 'ws://127.0.0.1:1/vcp-distributed-server/VCP_Key=invalid', vcpKey: 'unit-test-key', timeoutMs: 2000 });
  assert.equal(explicit.wsUrl, 'ws://127.0.0.1:1/vcp-distributed-server/VCP_Key=invalid');
  assert.equal(explicit.timeoutMs, 2000);
});

test('VCPToolBridge unreachable endpoint rejects without exposing key', async () => {
  const { callBackendTool } = require('../vcpToolBridgeClient');
  await assert.rejects(callBackendTool('AgentAssistant', { agent_name: 'builder', prompt: 'probe' }, {
    wsUrl: 'ws://127.0.0.1:1/vcp-distributed-server/VCP_Key=invalid', timeoutMs: 2000
  }), error => {
    assert.doesNotMatch(error.message, /invalid/);
    assert.match(error.message, /VCPToolBridge/);
    return true;
  });
});

test('AC-2 real VCPToolBridge dispatch rebinds task and persists JEV timing', async t => {
  const os = require('node:os');
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const plugin = require('../index');
  const { callBackendTool } = require('../vcpToolBridgeClient');
  try { resolveBridgeConfig(); } catch { t.skip('Live VCPToolBridge config not present in isolated environment'); return; }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ef-crossend-real-'));
  let newDelegationId;
  let taskId;
  try {
    const repo = path.join(root, 'repo');
    await fs.mkdir(repo);
    execFileSync('git', ['init'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.test'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'CrossEndTest'], { cwd: repo });
    await fs.writeFile(path.join(repo, 'add.js'), 'module.exports = (a, b) => a + b;\n');
    await fs.writeFile(path.join(repo, 'add.test.js'), "const test = require('node:test'); const assert = require('node:assert/strict'); const add = require('./add'); test('deliberately failing fixture', () => assert.equal(add(2, 3), 6));\n");
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'fixture'], { cwd: repo });
    let wakes = 0;
    const appDataDir = path.join(root, 'AppData');
    await fs.mkdir(path.join(appDataDir, 'AgentGroups'), { recursive: true });
    await plugin.init({
      ledgerPath: path.join(root, 'ledger.json'), blackboxDirectory: path.join(root, 'blackbox'), appDataDir,
      wakeTopic: async () => { wakes++; }, notifyUser: async () => {},
      humanListenerOptions: { userDataDir: root, pollIntervalMs: 60000 },
      jev: async () => ({ valid: true, jevDecisionMs: 7, decision: { action: 'return_to_worker', targetSeat: 'KerrDS', reasonCode: 'tests_failed_return' } })
    });
    const tracked = await plugin.handleCommand('Track', { id: 'aa-delegation-crossend-1', topicId: 'crossend-topic', workerAgent: 'KerrDS', availableSeats: ['KerrDS', '太易审查'], pipeline: { worker: 'KerrDS', reviewer: '太易审查' }, workDir: repo, targetFiles: ['add.js'], taskGoal: 'Fix addition', testCommand: 'node --test add.test.js' });
    taskId = tracked.entry.taskId;
    let publishEvent;
    plugin.registerAdapter({ onEvent(fn) { publishEvent = fn; return () => {}; } });
    await fs.writeFile(path.join(repo, 'add.js'), 'module.exports = (a, b) => a * b;\n');
    await publishEvent({ source: 'AgentAssistant', delegationId: 'aa-delegation-crossend-1', status: 'completed', payload: 'Implemented; tests need review', eventId: 'crossend-real-receipt' });
    assert.equal(wakes, 0);
    const ledger = JSON.parse(await fs.readFile(path.join(root, 'ledger.json'), 'utf8'));
    const task = ledger.taskState.tasks.find(x => x.taskId === taskId);
    newDelegationId = task.delegationId;
    assert.match(newDelegationId, /^aa-delegation-\d+-[a-f0-9]+$/i);
    assert.notEqual(newDelegationId, 'aa-delegation-crossend-1');
    console.log(`AC-2 real delegation created: ${newDelegationId}`);
    assert.equal(task.status, 'RUNNING');
    assert.ok(ledger.entries.some(e => e.id === newDelegationId && e.taskId === taskId && e.status === 'pending'));
    const day = new Date().toISOString().slice(0, 10);
    const rows = (await fs.readFile(path.join(root, 'blackbox', `blackbox-${day}.jsonl`), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(rows.some(row => typeof row.jevDecisionMs === 'number' && row.jevDecisionMs > 0));
  } finally {
    if (newDelegationId) {
      try { await callBackendTool('AgentAssistant', { cancel_delegation: newDelegationId, maid: 'EventFlowlock' }); }
      catch (error) { console.error(`Unable to cancel test delegation ${newDelegationId}: ${error.message}`); }
    }
    await plugin.shutdown();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('AC-2 unreachable production bridge hard-fuses and redacts endpoint key', async t => {
  const os = require('node:os');
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const plugin = require('../index');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ef-crossend-fuse-'));
  t.after(async () => { await plugin.shutdown(); await fs.rm(root, { recursive: true, force: true }); });
  const notices = [];
  await plugin.init({
    ledgerPath: path.join(root, 'ledger.json'), blackboxDirectory: path.join(root, 'blackbox'),
    bridgeConfig: { wsUrl: 'ws://127.0.0.1:1/vcp-distributed-server/VCP_Key=secret-test-key', timeoutMs: 2000 },
    notifyUser: async n => notices.push(n),
    jev: async () => ({ valid: true, jevDecisionMs: 5, decision: { action: 'return_to_worker', targetSeat: 'KerrDS', reasonCode: 'tests_failed_return' } }),
    realitySensor: { collect: async () => ({ securityFence: { violated: false }, tests: { executed: true, exitCode: 1, errorStack: 'fixture failure' }, git: { available: false } }) }
  });
  const tracked = await plugin.handleCommand('Track', { id: 'aa-delegation-unreachable', topicId: 'crossend-fuse-topic', workerAgent: 'KerrDS', availableSeats: ['KerrDS', '太易审查'], pipeline: { worker: 'KerrDS', reviewer: '太易审查' }, testCommand: 'node --test add.test.js' });
  let publishEvent;
  plugin.registerAdapter({ onEvent(fn) { publishEvent = fn; return () => {}; } });
  await publishEvent({ source: 'AgentAssistant', delegationId: 'aa-delegation-unreachable', status: 'completed', payload: 'failed tests', eventId: 'crossend-unreachable-receipt' });
  const ledger = JSON.parse(await fs.readFile(path.join(root, 'ledger.json'), 'utf8'));
  const task = ledger.taskState.tasks.find(x => x.taskId === tracked.entry.taskId);
  assert.equal(task.status, 'FUSED');
  assert.equal(task.fused, true);
  assert.equal(task.voided, true);
  assert.match(task.fuseReason, /dispatch_failed/);
  assert.doesNotMatch(task.fuseReason, /secret-test-key/);
  assert.ok(notices.length >= 1);
  const day = new Date().toISOString().slice(0, 10);
  const rows = (await fs.readFile(path.join(root, 'blackbox', `blackbox-${day}.jsonl`), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(rows.some(row => row.eventType === 'fused'));
});
