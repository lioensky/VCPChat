'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const { ProjectEventLedger } = require('../orphanHandoffDetector');
const { ProjectForgeAdapter } = require('../adapters/projectForgeAdapter');
const { WakeupDispatcher } = require('../dispatcher');

async function fixture(t, { notifyUser = async () => {}, wakeTopic = async () => ({ ok: true }) } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ef-orphan-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const ledger = new ProjectEventLedger({ filePath: path.join(dir, 'ledger.json') });
  await ledger.load();
  await ledger._mutate(() => {
    ledger.data.projects.p1 = { topicId: 'group_topic_test', agentName: 'Nova', orphanFirstSeenAt: null, orphanWakeCount: 0 };
  });
  let now = 0;
  const adapter = new ProjectForgeAdapter({
    ledger,
    fetchProject: async () => ({ id: 'p1', status: 'review', todos: [] }),
    notifyUser,
    now: () => now,
    graceMs: 90000,
    pollIntervalMs: 60000,
  });
  const dispatcher = new WakeupDispatcher({ ledger, wakeTopic, backoffBaseMs: 1 });
  adapter.onEvent(event => dispatcher.handleEvent(event));
  adapter.running = true;
  dispatcher.resume();
  return { ledger, adapter, dispatcher, setNow: value => { now = value; } };
}

test('adapter persists and dispatches one orphan wake', async t => {
  const calls = [];
  const f = await fixture(t, { wakeTopic: async (...args) => { calls.push(args); return { ok: true }; } });
  t.after(() => { f.dispatcher.stop(); f.adapter.stop(); });
  await f.adapter._pollOrphans();
  f.setNow(90000);
  await f.adapter._pollOrphans();
  assert.equal(calls.length, 1);
  const orphan = f.ledger.snapshot().entries.filter(e => e.orphanHandoff && e.projectId === 'p1');
  assert.equal(orphan.length, 1);
  assert.equal(Object.values(orphan[0].dispatchRecords || {}).every(r => r.confirmed), true);
});

test('unconfirmed dispatch blocks duplicate enqueue after another grace period', async t => {
  let entered;
  let release;
  const wakeStarted = new Promise(resolve => { entered = resolve; });
  const wakeGate = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { wakeTopic: async () => { entered(); await wakeGate; return { ok: true }; } });
  t.after(() => { f.dispatcher.stop(); f.adapter.stop(); });
  let firstPoll;
  try {
    await f.adapter._pollOrphans();
    f.setNow(90000);
    firstPoll = f.adapter._pollOrphans();
    await wakeStarted;
    f.setNow(180000);
    await f.adapter._pollOrphans();
    const orphan = f.ledger.snapshot().entries.filter(e => e.orphanHandoff && e.projectId === 'p1');
    assert.equal(orphan.length, 1);
    const records = Object.values(orphan[0].dispatchRecords || {});
    assert.equal(records.length, 1);
    assert.equal(records[0].confirmed, false);
  } finally {
    release();
    await firstPoll;
  }
});

test('adapter isolates failed notification and records one circuit alert attempt', async t => {
  const notices = [];
  const f = await fixture(t, { notifyUser: async notice => { notices.push(notice); throw new Error('Bearer fake-secret-token'); } });
  t.after(() => { f.dispatcher.stop(); f.adapter.stop(); });
  await f.ledger._mutate(() => {
    f.ledger.data.projects.p1 = { topicId: 'group_topic_test', agentName: 'Nova', orphanFirstSeenAt: 0, orphanWakeCount: 2 };
  });
  f.setNow(90000);
  await f.adapter._pollOrphans();
  await f.adapter._pollOrphans();
  assert.equal(notices.length, 1);
  assert.equal(f.ledger.snapshot().projects.p1.circuitOpen, true);
});

test('WAIT_HUMAN remains silent and creates no dispatcher entry', async t => {
  const calls = [];
  const f = await fixture(t, { wakeTopic: async (...args) => { calls.push(args); return { ok: true }; } });
  t.after(() => { f.dispatcher.stop(); f.adapter.stop(); });
  await f.ledger._mutate(() => { f.ledger.data.projects.p1.waitState = 'WAIT_HUMAN'; });
  f.setNow(200000);
  await f.adapter._pollOrphans();
  assert.equal(calls.length, 0);
  assert.equal(f.ledger.snapshot().entries.filter(e => e.orphanHandoff).length, 0);
});
