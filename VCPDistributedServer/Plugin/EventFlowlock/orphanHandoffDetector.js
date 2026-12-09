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

// Keep the existing atomic writer and cross-process lock; the base v1 loader
// deliberately selects known fields, so restore the extension inside that lock.
class ProjectEventLedger extends EventLedger {
  async _readLatest() {
    await super._readLatest();
    const parsed = JSON.parse(await this.fs.readFile(this.filePath, 'utf8'));
    this.data.projects = Object.assign(Object.create(null), parsed.projects && typeof parsed.projects === 'object' && !Array.isArray(parsed.projects) ? parsed.projects : {});
  }
  async _mutate(fn) {
    return super._mutate(() => {
      this.data.projects ||= Object.create(null);
      const value = fn();
      for (const entry of this.data.entries) {
        if (!entry.projectId || entry.orphanHandoff) continue;
        const id = String(entry.projectId);
        if (!Object.hasOwn(this.data.projects, id)) this.data.projects[id] = {};
        const meta = this.data.projects[id];
        if (!meta.topicId && entry.topicId) meta.topicId = entry.topicId;
        if (!meta.agentName && entry.agentName) meta.agentName = entry.agentName;
      }
      return value;
    });
  }
}

module.exports = { evaluateOrphanHandoff, ProjectEventLedger };
