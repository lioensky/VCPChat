'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateOrphanHandoff } = require('../orphanHandoffDetector');

const snapshot = (overrides = {}) => ({
  projectId: 'p1', status: 'review', hasDoingTodo: false, pendingCount: 0, ...overrides,
});

test('captures orphan handoff at the 90s boundary for review and doing projects', () => {
  for (const hasDoingTodo of [false, true]) {
    const project = snapshot({ hasDoingTodo });
    let result = evaluateOrphanHandoff(project, {}, 0);
    assert.equal(result.action, 'wait_grace');
    result = evaluateOrphanHandoff(project, result.nextMeta, 89999);
    assert.equal(result.action, 'wait_grace');
    result = evaluateOrphanHandoff(project, result.nextMeta, 90000);
    assert.equal(result.action, 'wake');
    assert.equal(result.reason, 'orphan_handoff');
  }
});

test('WAIT_HUMAN resets orphan detection beyond the grace period', () => {
  const project = snapshot();
  const first = evaluateOrphanHandoff(project, { waitState: 'WAIT_HUMAN' }, 0);
  assert.equal(first.action, 'reset');
  const later = evaluateOrphanHandoff(project, first.nextMeta, 90001);
  assert.equal(later.action, 'reset');
  assert.equal(later.nextMeta.orphanWakeCount, 0);
});

test('opens circuit after two wakes, alerts once, then stays silent until reset', () => {
  const project = snapshot();
  let meta = {};
  let result = evaluateOrphanHandoff(project, meta, 0);
  assert.equal(result.action, 'wait_grace');
  meta = result.nextMeta;
  result = evaluateOrphanHandoff(project, meta, 90000);
  assert.equal(result.action, 'wake');
  meta = result.nextMeta;
  result = evaluateOrphanHandoff(project, meta, 180000);
  assert.equal(result.action, 'wake');
  meta = result.nextMeta;
  result = evaluateOrphanHandoff(project, meta, 270000);
  assert.equal(result.action, 'circuit_open');
  assert.equal(result.shouldAlert, true);
  meta = result.nextMeta;
  result = evaluateOrphanHandoff(project, meta, 270001);
  assert.equal(result.action, 'silent');
  assert.equal(result.shouldAlert, false);
  result = evaluateOrphanHandoff(snapshot({ pendingCount: 1 }), meta, 270002);
  assert.equal(result.action, 'reset');
  assert.equal(result.nextMeta.circuitOpen, false);
});

test('invalid pendingCount values reset without entering grace or waking', () => {
  for (const pendingCount of [undefined, '0', -1, NaN]) {
    const result = evaluateOrphanHandoff(snapshot({ pendingCount }), {}, 90000);
    assert.equal(result.action, 'reset', `pendingCount=${String(pendingCount)}`);
    assert.equal(result.nextMeta.orphanFirstSeenAt, null);
    assert.equal(result.nextMeta.orphanWakeCount, 0);
  }
});
