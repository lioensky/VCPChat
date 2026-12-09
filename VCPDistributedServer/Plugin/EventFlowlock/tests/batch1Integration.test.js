'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const plugin = require('../index');
const { normalizePath, overlaps } = require('../taskScheduler');

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eventflowlock-b1-'));
  t.after(async () => { await plugin.shutdown(); await fs.rm(dir, { recursive: true, force: true }); });
  const ledgerPath = path.join(dir, 'ledger.json');
  await plugin.init({ ledgerPath, wakeTopic: async () => {}, notifyUser: async () => {} });
  return { dir, ledgerPath };
}

test('batch1: persisted task state restores without crossing delegations', async t => {
  const { ledgerPath } = await fixture(t);
  const a = await plugin.handleCommand('Track', { id: 'delegation-a', topicId: 'topic-a', taskId: 'EF-20261208-AAAA', workerAgent: 'A', workDir: 'D:\\Repo\\App', targetFiles: ['src/a.js'], history: ['ctx-a'] });
  const b = await plugin.handleCommand('Track', { id: 'delegation-b', topicId: 'topic-b', taskId: 'EF-20261208-BBBB', workerAgent: 'B', workDir: 'D:\\Repo\\Other', targetFiles: ['src/b.js'], history: ['ctx-b'] });
  await plugin.init({ ledgerPath, wakeTopic: async () => {}, notifyUser: async () => {} });
  const status = await plugin.handleCommand('Status');
  assert.equal(status.taskStats.total, 2);
  const raw = JSON.parse(await fs.readFile(ledgerPath, 'utf8'));
  assert.deepEqual(raw.taskState.delegations, [['delegation-a', a.entry.taskId], ['delegation-b', b.entry.taskId]]);
  assert.deepEqual(raw.taskState.tasks.map(x => x.context.history), [['ctx-a'], ['ctx-b']]);
  assert.equal(raw.entries.find(x => x.id === 'delegation-a').taskId, 'EF-20261208-AAAA');
  assert.equal(raw.entries.find(x => x.id === 'delegation-b').taskId, 'EF-20261208-BBBB');
});

test('batch1: all legacy commands and task release paths remain compatible', async t => {
  await fixture(t);
  assert.equal((await plugin.handleCommand('ToggleGlobal', { enabled: true })).enabled, true);
  const legacy = await plugin.handleCommand('Track', { id: 'legacy', topicId: 'topic-legacy' });
  assert.equal(legacy.entry.taskId, undefined);
  const scheduled = await plugin.handleCommand('Track', { id: 'auto-task', topicId: 'topic-auto', workerAgent: 'A', workDir: 'D:\\Repo\\Auto' });
  assert.ok(scheduled.entry.taskId);
  const explicit = await plugin.handleCommand('Track', { id: 'explicit', topicId: 'topic-explicit', taskId: 'EF-20261208-CCCC', workerAgent: 'A', workDir: 'D:\\Repo\\Explicit' });
  assert.equal(explicit.entry.taskId, 'EF-20261208-CCCC');
  assert.equal((await plugin.handleCommand('Status')).taskStats.total, 2);
  assert.equal((await plugin.handleCommand('ListPending')).length, 3);
  await plugin.handleCommand('Untrack', { id: 'auto-task' });
  assert.equal((await plugin.handleCommand('Status')).taskStats.closed, 1);
  await plugin.handleCommand('MarkDelivered', { id: 'explicit', force: true });
  assert.equal((await plugin.handleCommand('Status')).taskStats.closed, 2);
  assert.equal((await plugin.handleCommand('SetShadowMode', { enabled: true })).shadowMode, true);
  assert.equal((await plugin.handleCommand('ShadowReport')).shadowMode, true);
  await plugin.handleCommand('ToggleGlobal', { enabled: false });
  await plugin.handleCommand('ArchiveTerminals', { maxTerminalEntries: 0 });
});

test('batch1: Windows directory-child conflict normalizes and releases on cancellation/errors', async () => {
  const { TaskScheduler } = require('../taskScheduler');
  assert.equal(normalizePath('D:\\Repo\\App'), 'd:/repo/app');
  assert.equal(overlaps('dir:D:\\Repo\\App', 'file:d:/repo/app/src/a.js'), true);
  const s = new TaskScheduler({ seatLimits: { A: 2 } });
  const a = s.create({ delegationId: 'win-a', agent: 'A', workDir: 'D:\\Repo\\App' });
  const b = s.create({ delegationId: 'win-b', agent: 'A', targetFiles: ['d:/repo/app/src/a.js'] });
  assert.deepEqual(s.dispatch().map(x => x.taskId), [a.taskId]);
  assert.equal(s.cancel(a.taskId), true);
  assert.equal(s.tasks.get(b.taskId).status, 'RUNNING');
  await assert.rejects(s.run(b.taskId, async () => { throw new Error('expected worker error'); }), /expected worker error/);
  assert.equal(s.activeResources.size, 0);
  assert.equal(s.activeSeats.get('A'), 0);
});
