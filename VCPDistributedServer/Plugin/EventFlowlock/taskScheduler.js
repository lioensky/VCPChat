'use strict';
const crypto = require('node:crypto');
const TASK_STATUSES = Object.freeze({ QUEUED: 'QUEUED', RUNNING: 'RUNNING', PENDING_FINAL_ACCEPTANCE: 'PENDING_FINAL_ACCEPTANCE', FUSED: 'FUSED', CLOSED: 'CLOSED' });
const REJECT_PATTERN = /^\[REJECT:\s*(EF-\d{8}-[A-Z0-9]+)\]$/;
function normalizePath(value) { return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').replace(/^([a-z]):/, (_, drive) => `${drive.toLowerCase()}:`).toLowerCase(); }
function overlaps(a, b) { a = normalizePath(a).replace(/^(dir:|file:)/, ''); b = normalizePath(b).replace(/^(dir:|file:)/, ''); return !!a && !!b && (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)); }
class TaskScheduler {
  constructor({ seatLimits = {}, defaultSeatLimit = 1, persistence = null } = {}) { this.seatLimits = new Map(Object.entries(seatLimits)); this.defaultSeatLimit = Math.max(1, Number(defaultSeatLimit) || 1); this.tasks = new Map(); this.delegations = new Map(); this.voidedTaskIds = new Set(); this.queue = []; this.activeSeats = new Map(); this.activeResources = new Map(); this.activeTasks = new Set(); this.sequence = 0; this.persistence = persistence; }
  async restore() { const saved = await this.persistence?.loadTaskState?.(); if (!saved) return; this.tasks = new Map((saved.tasks || []).map(task => [task.taskId, task])); this.delegations = new Map(saved.delegations || []); this.voidedTaskIds = new Set(saved.voidedTaskIds || []); this.sequence = Number(saved.sequence) || 0; this.queue = []; this.activeSeats.clear(); this.activeResources.clear(); this.activeTasks.clear(); for (const task of this.tasks.values()) { if (task.status === TASK_STATUSES.RUNNING) task.status = TASK_STATUSES.QUEUED; if (task.status === TASK_STATUSES.QUEUED) this.queue.push(task.taskId); } this._sort(); }
  async persist() { await this.persistence?.saveTaskState?.({ tasks: [...this.tasks.values()], delegations: [...this.delegations], sequence: this.sequence, voidedTaskIds: [...this.voidedTaskIds] }); }
  create({ delegationId, taskId, agent, context = {}, priority = 0, seatLimit, workDir = '', targetFiles = [], pipeline = null, maxRounds = 5 } = {}) {
    if (!delegationId || !agent) throw new TypeError('delegationId and agent are required');
    const terminal = task => task && (task.voided === true || [TASK_STATUSES.CLOSED, TASK_STATUSES.FUSED].includes(task.status));
    if (taskId && (this.voidedTaskIds.has(taskId) || terminal(this.tasks.get(taskId)))) throw new Error(`Cannot reuse voided or terminal TaskID: ${taskId}`);
    const delegationKey = String(delegationId);
    if (this.delegations.has(delegationKey)) {
      const existingId = this.delegations.get(delegationKey);
      const existing = this.tasks.get(existingId);
      if (terminal(existing) || this.voidedTaskIds.has(existingId)) this.delegations.delete(delegationKey);
      else if (existing && [TASK_STATUSES.QUEUED, TASK_STATUSES.RUNNING, TASK_STATUSES.PENDING_FINAL_ACCEPTANCE].includes(existing.status)) return existing;
      else this.delegations.delete(delegationKey);
    }
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    taskId ||= `EF-${day}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    if (this.tasks.has(taskId) || this.voidedTaskIds.has(taskId)) throw new Error(`Cannot reuse voided or terminal TaskID: ${taskId}`);
    const task = { taskId, delegationId: delegationKey, agent: String(agent), context: structuredClone(context), status: TASK_STATUSES.QUEUED, totalTurns: 0, stepSeq: 0, maxRounds: Number.isFinite(Number(maxRounds)) ? Math.max(1, Math.floor(Number(maxRounds))) : 5, priority: Number(priority) || 0, ...(seatLimit ? { seatLimit: Number(seatLimit) } : {}), workDir: String(workDir || ''), targetFiles: [...new Set((targetFiles || []).map(String))], pipeline: pipeline == null ? null : structuredClone(pipeline), createdAt: Date.now(), queuedAt: Date.now(), rsi: { totalTurns: 0, queueMs: 0, executionMs: 0, rejectionReason: null, rejectRecords: [] }, _order: ++this.sequence };
    this.tasks.set(taskId, task); this.delegations.set(task.delegationId, taskId); this.queue.push(taskId); this._sort(); return task;
  }
  _sort() { this.queue.sort((a, b) => this.tasks.get(a)._order - this.tasks.get(b)._order); }
  async rebindDelegation(taskId, newDelegationId, { agent } = {}) {
    const task = this.tasks.get(String(taskId));
    const nextId = String(newDelegationId || '').trim();
    if (!task || !nextId) throw new TypeError('taskId and newDelegationId are required');
    if ([TASK_STATUSES.CLOSED, TASK_STATUSES.FUSED].includes(task.status)) throw new Error(`Cannot rebind terminal task: ${task.taskId}`);
    const oldId = String(task.delegationId || '');
    if (oldId && this.delegations.get(oldId) === task.taskId) this.delegations.delete(oldId);
    task.delegationId = nextId;
    task.agent = agent || task.agent;
    task.status = TASK_STATUSES.RUNNING;
    this.delegations.set(nextId, task.taskId);
    await this.persist();
    return task;
  }

  acceptReceipt(delegationId, taskId, stepSeq, patch = {}) { if (this.delegations.get(String(delegationId)) !== taskId) return false; const task = this.tasks.get(taskId); const seq = Number(stepSeq); if (!task || !Number.isSafeInteger(seq) || seq !== task.stepSeq + 1) return false; task.stepSeq = seq; const allowed = new Set(['lastArtifact', 'artifact', 'summary', 'output', 'metadata', 'receiptMeta']); if (patch && typeof patch === 'object' && !Array.isArray(patch)) { for (const key of Object.keys(patch)) { if (allowed.has(key) && !['__proto__', 'constructor', 'prototype'].includes(key)) task[key] = structuredClone(patch[key]); } } return true; }
  _resources(task) { return [...(task.workDir ? [`dir:${normalizePath(task.workDir)}`] : []), ...task.targetFiles.map(file => `file:${normalizePath(file)}`)]; }
  _canRun(task) { const limit = Math.max(1, Number(task.seatLimit || this.seatLimits.get(task.agent)) || this.defaultSeatLimit); return (this.activeSeats.get(task.agent) || 0) < limit && ![...this.tasks.values()].some(other => other.taskId !== task.taskId && other.status === TASK_STATUSES.RUNNING && this._resources(task).some(x => this._resources(other).some(y => overlaps(x, y)))); }
  dispatch() { const started = []; this._sort(); for (const id of [...this.queue]) { const task = this.tasks.get(id); if (!task || !this._canRun(task)) continue; this.queue.splice(this.queue.indexOf(id), 1); task.status = TASK_STATUSES.RUNNING; task.startedAt = Date.now(); task.rsi.queueMs = task.startedAt - task.queuedAt; this.activeSeats.set(task.agent, (this.activeSeats.get(task.agent) || 0) + 1); this.activeTasks.add(id); for (const key of this._resources(task)) this.activeResources.set(key, id); started.push(task); } return started; }
  async run(taskId, worker) { const task = this.tasks.get(taskId); if (!task || task.status !== TASK_STATUSES.RUNNING) throw new Error('Task is not running'); try { return await worker(task); } finally { task.rsi.executionMs += Date.now() - task.startedAt; if (task.status === TASK_STATUSES.RUNNING) task.status = TASK_STATUSES.CLOSED; this._release(task); this.dispatch(); await this.persist(); } }
  _release(task) { if (!this.activeTasks.delete(task.taskId)) return; this.activeSeats.set(task.agent, Math.max(0, (this.activeSeats.get(task.agent) || 1) - 1)); for (const key of this._resources(task)) if (this.activeResources.get(key) === task.taskId) this.activeResources.delete(key); }
  cancel(taskId, status = TASK_STATUSES.CLOSED) { const task = this.tasks.get(taskId); if (!task) return false; this.queue = this.queue.filter(id => id !== taskId); if (task.status === TASK_STATUSES.RUNNING) this._release(task); task.status = status; task.voided = true; task.voidedAt = Date.now(); this.voidedTaskIds.add(taskId); if (this.delegations.get(task.delegationId) === taskId) this.delegations.delete(task.delegationId); this.dispatch(); return true; }
  stats() { return { queued: this.queue.length, running: [...this.tasks.values()].filter(t => t.status === TASK_STATUSES.RUNNING).length, pendingFinalAcceptance: [...this.tasks.values()].filter(t => t.status === TASK_STATUSES.PENDING_FINAL_ACCEPTANCE).length, fused: [...this.tasks.values()].filter(t => t.status === TASK_STATUSES.FUSED).length, closed: [...this.tasks.values()].filter(t => t.status === TASK_STATUSES.CLOSED).length, total: this.tasks.size }; }
  reject(text, reason = '') { const match = REJECT_PATTERN.exec(String(text)); if (!match) return null; const task = this.tasks.get(match[1]); if (!task) return null; task.rsi.rejectionReason = String(reason); task.rsi.rejectRecords.push({ at: Date.now(), reason: String(reason) }); return task; }
}
module.exports = { TaskScheduler, TASK_STATUSES, REJECT_PATTERN, normalizePath, overlaps };
