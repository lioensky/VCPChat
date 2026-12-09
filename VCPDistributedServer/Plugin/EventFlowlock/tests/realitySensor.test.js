'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { RealitySensor, collectRealitySnapshot, detectForbiddenEdits, PROTECTED_CORE_PATTERNS } = require('../realitySensor');
test('collects real git status and diff and detects protected edits', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ef-sensor-')); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  execFileSync('git', ['init'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'sensor@example.test'], { cwd: dir }); execFileSync('git', ['config', 'user.name', 'Sensor'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'index.js'), 'before\n'); execFileSync('git', ['add', 'index.js'], { cwd: dir }); execFileSync('git', ['commit', '-m', 'base'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'index.js'), 'before\nafter\n'); await fs.writeFile(path.join(dir, 'new.txt'), 'new\n');
  const snapshot = await collectRealitySnapshot({ workDir: dir });
  assert.equal(snapshot.git.available, true); assert.ok(snapshot.git.changedFiles.includes('index.js')); assert.ok(snapshot.git.untrackedFiles.includes('new.txt'));
  assert.equal(snapshot.git.securityFence.violated, true); assert.equal(snapshot.git.diff.insertions, 1);
});
test('missing/non-git workDir degrades gracefully', async () => {
  assert.equal((await collectRealitySnapshot({ workDir: '' })).git.available, false);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ef-nogit-'));
  try { assert.equal((await collectRealitySnapshot({ workDir: dir })).git.available, false); } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
test('injected runner, command runner, timeout and bounded fields', async () => {
  const snapshot = await new RealitySensor({ workDir: '', testRunner: async () => ({ exitCode: 3, stderr: 'x'.repeat(100) }), maxErrorChars: 10, maxSummaryChars: 5, workerSummary: '123456789', toolRecords: [{ status: 'failed', error: 'z'.repeat(300) }, { status: 'success' }], humanIntervention: { text: 'h'.repeat(700), topicId: 'topic' } }).collect();
  assert.equal(snapshot.tests.exitCode, 3); assert.equal(snapshot.tests.errorStack.length, 10); assert.equal(snapshot.workerSummary, '12345');
  assert.equal(snapshot.toolRecords.total, 2); assert.equal(snapshot.toolRecords.succeeded, 1); assert.equal(snapshot.toolRecords.recentFailures[0].length, 200); assert.equal(snapshot.humanIntervention.text.length, 600);
  const command = await collectRealitySnapshot({ testCommand: [process.execPath, '-e', 'process.exit(7)'], timeout: 3000 }); assert.equal(command.tests.exitCode, 7);
  const timed = await collectRealitySnapshot({ testCommand: [process.execPath, '-e', 'setTimeout(()=>{},1000)'], timeout: 30 }); assert.equal(timed.tests.timedOut, true);
});
test('fence catches core paths and blackbox logs without false positives', () => {
  assert.ok(PROTECTED_CORE_PATTERNS.includes('taskScheduler.js'));
  assert.deepEqual(detectForbiddenEdits(['ledger/blackbox-run.jsonl', 'index.js', 'src/app.js']), { violated: true, violatedFiles: ['ledger/blackbox-run.jsonl', 'index.js'] });
  assert.equal(detectForbiddenEdits(['ledger/other.jsonl', 'src/app.js']).violated, false);
});
test('blocks unsupported testCommand runners safely', async () => {
  const sensor = new RealitySensor();
  const s = await sensor.collect({ testCommand: ['powershell', '-Command', 'echo pwned'] });
  assert.equal(s.tests.executed, true);
  assert.equal(s.tests.exitCode, null);
  assert.match(s.tests.errorStack, /Unsupported test runner/i);
});
test('includes staged git diff numstat in snapshot', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ef-sensor-staged-'));
  try {
    execFileSync('git', ['init'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, windowsHide: true });
    await fs.writeFile(path.join(dir, 'app.js'), 'a\n', 'utf8');
    execFileSync('git', ['add', 'app.js'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });
    await fs.writeFile(path.join(dir, 'app.js'), 'a\nb\nc\n', 'utf8');
    execFileSync('git', ['add', 'app.js'], { cwd: dir, windowsHide: true });
    const snapshot = await new RealitySensor({ workDir: dir }).collect();
    assert.equal(snapshot.git.available, true);
    assert.equal(snapshot.git.diff.insertions, 2);
    assert.equal(snapshot.securityFence.violated, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
test('blocks path-spoofed whitelisted runner and keeps allowlist private', async () => {
  const sensorModule = require('../realitySensor');
  assert.equal(sensorModule.ALLOWED_TEST_RUNNERS, undefined);
  const sensor = new RealitySensor();
  const spoofedAbs = await sensor.collect({ testCommand: ['C:\\malicious\\node.exe', '-e', 'process.exit(0)'] });
  assert.equal(spoofedAbs.tests.executed, true);
  assert.equal(spoofedAbs.tests.exitCode, null);
  assert.match(spoofedAbs.tests.errorStack, /Runner path is not allowed/i);
  const spoofedRel = await sensor.collect({ testCommand: ['./fake/npm', '--version'] });
  assert.equal(spoofedRel.tests.executed, true);
  assert.equal(spoofedRel.tests.exitCode, null);
  assert.match(spoofedRel.tests.errorStack, /Runner path is not allowed/i);
});
