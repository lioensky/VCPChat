'use strict';

const { EventLedger } = require('./ledger');

function evaluateOrphanHandoff(projectSnapshot, projectMeta = {}, nowMs, opts = {}) {
  const { graceMs = 90000, maxOrphanWakes = 2 } = opts;
  const nextMeta = { ...projectMeta };
  const { status, hasDoingTodo, pendingCount } = projectSnapshot || {};
  if (typeof pendingCount !== 'number' || !Number.isInteger(pendingCount) || pendingCount < 0 || nextMeta.waitState === 'WAIT_HUMAN' || status === 'accepted' || pendingCount > 0 || (status !== 'review' && !hasDoingTodo)) {
    Object.assign(nextMeta, { orphanFirstSeenAt: null, orphanWakeCount: 0, circuitOpen: false, alertedAt: null });
    return { action: 'reset', nextMeta };
  }
  if (nextMeta.circuitOpen) return { action: 'silent', shouldAlert: false, nextMeta };
  if (nextMeta.orphanFirstSeenAt == null) {
    nextMeta.orphanFirstSeenAt = nowMs;
    return { action: 'wait_grace', nextMeta };
  }
  if (nowMs - nextMeta.orphanFirstSeenAt < graceMs) return { action: 'wait_grace', nextMeta };
  if ((nextMeta.orphanWakeCount || 0) < maxOrphanWakes) {
    nextMeta.orphanWakeCount = (nextMeta.orphanWakeCount || 0) + 1;
    nextMeta.orphanFirstSeenAt = nowMs;
    return { action: 'wake', reason: 'orphan_handoff', nextMeta };
  }
  Object.assign(nextMeta, { circuitOpen: true, alertedAt: nowMs });
  return { action: 'circuit_open', reason: 'orphan_handoff_circuit_open', shouldAlert: true, nextMeta };
}

module.exports = {evaluateOrphanHandoff,ProjectEventLedger:EventLedger};
