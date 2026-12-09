'use strict';

const crypto = require('node:crypto');
const { evaluateOrphanHandoff } = require('../orphanHandoffDetector');

class ProjectForgeAdapter {
  constructor({ ledger, projectForge, fetchProject, notifyUser = async () => {}, now = Date.now, graceMs = 90000, maxOrphanWakes = 2, pollIntervalMs = 5000, listenBlocked = false } = {}) {
    if (!ledger) throw new TypeError('ledger is required');
    fetchProject ||= projectForge?.gui?.getProject && (async id => {
      const result = await projectForge.gui.getProject(id);
      return result?.project ? { ...result.project, todos: result.todos || [] } : result;
    });
    Object.assign(this, { ledger, projectForge, fetchProject, listenBlocked, notifyUser, now, graceMs, maxOrphanWakes });
    this.pollIntervalMs = Math.max(100, Number(pollIntervalMs) || 5000);
    this.handlers = new Set(); this.timer = null; this.running = false; this.seen = new Set(); this.polling = false;
    this.handler = payload => { void this._handle(payload).catch(() => {}); };
  }
  onEvent(fn) { if (typeof fn !== 'function') throw new TypeError('fn must be a function'); this.handlers.add(fn); return () => this.handlers.delete(fn); }
  async _handle(payload = {}) {
    if (!this.running) return false;
    const projectId = payload.projectId || payload.project?.id;
    if (!projectId) return false;
    const entries = this.ledger.snapshot().entries.filter(e => e.source === 'ProjectForge' && e.status === 'pending' && String(e.projectId) === String(projectId));
    if (!entries.length) return false;
    let project = payload.project || null;
    if (!project && this.fetchProject) { try { project = await this.fetchProject(projectId); } catch { return false; } }
    if (!this.running) return false;
    const todos = payload.todos || project?.todos || [];
    let status = null, reason = null;
    if (todos.length > 0 && todos.every(t => t.done || t.status === 'done')) status = 'completed';
    else if (payload.command === 'SubmitReport' && ['accepted', 'review'].includes(String(payload.status || payload.report?.status || project?.report?.status || '').toLowerCase())) status = 'completed';
    else if (this.listenBlocked && todos.some(t => t.status === 'blocked' || t.blocked === true)) {
      status = 'failed'; const blocked = todos.find(t => t.status === 'blocked' || t.blocked === true); reason = blocked.reason || blocked.note || 'ProjectForge todo blocked';
    }
    if (!status) return false;
    let emitted = false;
    for (const entry of entries) {
      const key = `${entry.id}:${status}:${payload.command || ''}`;
      if (this.seen.has(key)) continue;
      if (!this.running) return false;
      const updated = await this.ledger.markStatus(entry.id, status, { lastError: reason });
      if (!updated || !this.running) return false;
      this.seen.add(key);
      const event = { eventId: key, source: 'ProjectForge', delegationId: entry.id, topicId: entry.topicId, agentName: entry.agentName, status,
        payload: reason ? { reason, projectId } : { projectId, command: payload.command, todos }, timestamp: new Date().toISOString() };
      for (const fn of this.handlers) { if (!this.running) break; try { await fn(event); } catch { /* isolate */ } }
      emitted = true;
    }
    return emitted;
  }
  async _pollOrphans() {
    if (typeof this.ledger._mutate !== 'function') return;
    // Refresh under the same file lock before enumerating other processes' Track calls.
    await this.ledger._mutate(() => {});
    if (!this.running || !this.ledger.snapshot().enabled) return;
    for (const projectId of Object.keys(this.ledger.snapshot().projects || {})) {
      if (!this.running) break;
      try {
        const project = await this.fetchProject(projectId);
        if (!project || project.deleted_at || !this.running) continue;
        const decision = await this.ledger._mutate(() => {
          const data = this.ledger.data;
          if (!data.enabled || !Object.hasOwn(data.projects || {}, projectId)) return null;
          const meta = data.projects[projectId];
          if (!meta.topicId) return null;
          // A deferred wake still belongs to the dispatcher: do not queue another.
          if (data.entries.some(e => e.orphanHandoff && e.projectId === projectId && Object.values(e.dispatchRecords || {}).some(r => !r.confirmed))) return null;
          const result = evaluateOrphanHandoff({ projectId, status: project.status,
            hasDoingTodo: (project.todos || []).some(t => t.status === 'doing'),
            pendingCount: data.entries.filter(e => e.projectId === projectId && e.status === 'pending').length
          }, meta, this.now(), { graceMs: this.graceMs, maxOrphanWakes: this.maxOrphanWakes });
          data.projects[projectId] = result.nextMeta;
          if (result.action === 'wake') {
            const id = `orphan-handoff:${projectId}:${crypto.randomUUID()}`;
            const event = { eventId: id, delegationId: id, source: 'ProjectForge', status: 'completed',
              topicId: meta.topicId, agentName: meta.agentName, reason: result.reason,
              payload: { reason: result.reason, projectId, instruction: '工程悬空移交，请核对现场并继续推进。' }, timestamp: new Date(this.now()).toISOString() };
            data.entries.push({ id, projectId, source: 'ProjectForge', topicId: meta.topicId, agentName: meta.agentName,
              status: 'completed', orphanHandoff: true, retryCount: 0,
              dispatchRecords: { [id]: { event, confirmed: false, lease: null } } });
            result.event = event;
          }
          return result;
        });
        if (!this.running || !decision) continue;
        if (decision.event) for (const fn of this.handlers) {
          if (!this.running) break;
          try { await fn(decision.event); } catch { /* durable dispatcher record retries on resume */ }
        }
        if (decision.action === 'circuit_open' && decision.shouldAlert) await this.notifyUser({
          title: `[EventFlowlock 已熔断] ${projectId}`,
          message: `工程 ${projectId} 悬空移交自动唤醒已达上限，请人工核对。`,
          projectId, topicId: decision.nextMeta.topicId, reason: decision.reason
        });
      } catch {
        const safeProjectId = /^[A-Za-z0-9._:-]{1,200}$/.test(projectId) ? projectId : '[redacted]';
        const safeSummary = '[exception details omitted]';
        console.warn(`[EventFlowlock] ProjectForge orphan poll failed projectId=${safeProjectId} stage=poll-orphan summary=${safeSummary}`);
      }
    }
  }
  async _poll() {
    if (!this.running || !this.fetchProject || this.polling) return;
    this.polling = true;
    try {
      for (const e of this.ledger.snapshot().entries.filter(x => x.source === 'ProjectForge' && x.status === 'pending')) {
        if (!this.running) break;
        try {
          const project = await this.fetchProject(e.projectId);
          if (!this.running) break;
          await this._handle({ projectId: e.projectId, project });
        } catch { /* isolate one project; continue polling the rest */ }
      }
      await this._pollOrphans();
    } finally { this.polling = false; }
  }
  start() {
    if (this.running) return; this.running = true;
    if (this.projectForge?.events?.on) this.projectForge.events.on('changed', this.handler);
    if (this.fetchProject) { this.timer = setInterval(() => void this._poll(), this.pollIntervalMs); this.timer.unref?.(); void this._poll(); }
  }
  stop() {
    this.running = false;
    if (this.projectForge?.events?.off) this.projectForge.events.off('changed', this.handler);
    else this.projectForge?.events?.removeListener?.('changed', this.handler);
    if (this.timer) clearInterval(this.timer); this.timer = null; this.handlers.clear();
  }
}
module.exports = { ProjectForgeAdapter };
