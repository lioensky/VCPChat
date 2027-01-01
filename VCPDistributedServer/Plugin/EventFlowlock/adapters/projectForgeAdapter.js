'use strict';

const crypto = require('node:crypto');
const { evaluateOrphanHandoff } = require('../orphanHandoffDetector');

class ProjectForgeAdapter {
  constructor({ ledger, clock, runEffect, projectForge, fetchProject, notifyUser = async () => {}, now = Date.now, graceMs = 90000, maxOrphanWakes = 2, pollIntervalMs = 5000, listenBlocked = false } = {}) {
    if (!ledger) throw new TypeError('ledger is required');
    fetchProject ||= projectForge?.gui?.getProject && (async id => {
      const result = await projectForge.gui.getProject(id);
      return result?.project ? { ...result.project, todos: result.todos || [] } : result;
    });
    Object.assign(this, { ledger, clock, runEffect, projectForge, fetchProject, listenBlocked, notifyUser, now, graceMs, maxOrphanWakes });
    this.pollIntervalMs = Math.max(100, Number(pollIntervalMs) || 5000);
    this.handlers = new Set(); this.running = false; this.polling = false;
    this.handler = payload => {
      const projectId = payload?.projectId || payload?.project?.id;
      if (!projectId || !ledger.project(projectId)) return;
      const p = this._handle(payload).then(() => {
        if (this.running && this.fetchProject && ledger.live) return this._pollOrphans(false, projectId);
      });
      (clock?.watch(p) || p).catch(() => {});
    };
  }
  onEvent(fn) { if (typeof fn !== 'function') throw new TypeError('fn must be a function'); this.handlers.add(fn); return () => this.handlers.delete(fn); }
  async _handle(payload = {}) {
    if (!this.running) return false;
    const projectId = payload.projectId || payload.project?.id;
    if (!projectId) return false;
    const entries = this.ledger.getPending('ProjectForge').filter(e => String(e.projectId) === String(projectId));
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
      const event = { eventId: key, source: 'ProjectForge', delegationId: entry.id, topicId: entry.topicId, agentName: entry.agentName, status, lastError: reason,
        payload: reason ? { reason, projectId } : { projectId, command: payload.command, todos }, timestamp: new Date().toISOString() };
      for (const fn of this.handlers) { if (!this.running) break; await fn(event); }
      emitted = true;
    }
    return emitted;
  }

  async _pollOrphans(dueOnly = false, changedId = null) {
    const db = this.ledger;
    if (!this.running || !this.fetchProject || !db.live) return;
    const rows = changedId ? [{ project_id: changedId }] : dueOnly ? db.all('SELECT project_id FROM projects WHERE grace_due_ms<=?', Date.now())
      : db.all(`SELECT project_id FROM projects WHERE (coalesce(json_extract(data_json,'$.waitState'),'')<>'WAIT_HUMAN'
        AND coalesce(json_extract(data_json,'$.idle'),0)=0 AND coalesce(json_extract(data_json,'$.circuitOpen'),0)=0)
        OR EXISTS(SELECT 1 FROM entries e WHERE e.project_id=projects.project_id AND e.is_head=1 AND e.status='pending')`);
    for (const { project_id: projectId } of rows) {
      if (!this.running) break;
      try {
        const project = await this.fetchProject(projectId);
        if (!this.running) break;
        if (project && !project.deleted_at) await this._handle({ projectId, project });
        const decision = await db.write(() => {
          const meta = db.project(projectId);
          if (!db.live || !meta?.topicId) return;
          const inflight = db.one(`SELECT 1 FROM entries e JOIN outbox o USING(entry_key)
            WHERE e.project_id=? AND e.is_head=1 AND json_extract(e.data_json,'$.orphanHandoff')=1
            AND o.state NOT IN ('acked','cancelled') LIMIT 1`, projectId);
          if (inflight) { db.saveProject(projectId, meta); return; }
          const result = evaluateOrphanHandoff({
            projectId, status: project?.deleted_at ? 'accepted' : project?.status,
            hasDoingTodo: (project?.todos || []).some(t => t.status === 'doing'),
            pendingCount: db.one("SELECT count(*) n FROM entries WHERE is_head=1 AND project_id=? AND status='pending'", projectId).n
          }, meta, this.now(), { graceMs: this.graceMs, maxOrphanWakes: this.maxOrphanWakes });
          result.nextMeta.idle = result.action === 'reset' && !!project &&
            !db.one("SELECT 1 FROM entries WHERE is_head=1 AND project_id=? AND status='pending'", projectId);
          const due = ['wait_grace', 'wake'].includes(result.action) ? result.nextMeta.orphanFirstSeenAt + this.graceMs : null;
          db.saveProject(projectId, result.nextMeta, due);
          if (result.action === 'wake') {
            const id = `orphan-handoff:${projectId}:${crypto.randomUUID()}`;
            const event = { eventId: id, delegationId: id, source: 'ProjectForge', status: 'completed',
              topicId: meta.topicId, agentName: meta.agentName, reason: result.reason,
              payload: { reason: result.reason, projectId, instruction: '工程悬空移交，请核对现场并继续推进。' }, timestamp: new Date(this.now()).toISOString() };

            db.put({ id, projectId, source: 'ProjectForge', topicId: meta.topicId, agentName: meta.agentName, status: 'completed', orphanHandoff: true });
            const row = db.entry(id);
            const seq = db.fact(row.entry_key, 'orphan', id);
            result.event = { ...event, effectId: db.queue(seq, 'wake', meta.topicId, { event }, row.entry_key) };
          }
          if (result.shouldAlert) {
            result.alert = { title: '[EventFlowlock 已熔断] ' + projectId, message: '工程 ' + projectId + ' 悬空移交自动唤醒已达上限，请人工核对。',
              projectId, topicId: meta.topicId, reason: result.reason };
            if (this.runEffect) result.effect = db.queue(db.fact('project:' + projectId, 'circuit', crypto.randomUUID()), 'notify', projectId, result.alert);
          }
          return result;
        });
        if (!this.running || !decision) continue;
        if (decision.event) for (const fn of this.handlers) await fn(decision.event);
        if (decision.effect) await this.runEffect(decision.effect);
        else if (decision.alert) await this.notifyUser(decision.alert);
      } catch {
        if (this.running) await db.write(() => db.run('UPDATE projects SET grace_due_ms=? WHERE project_id=? AND grace_due_ms<=?', Date.now() + this.pollIntervalMs, projectId, Date.now()));
        console.warn('[EventFlowlock] ProjectForge orphan poll failed (details omitted)');
      }
    }
  }
  async _poll() {
    if (this.polling) return;
    this.polling = true;
    try { await this._pollOrphans(); } finally { this.polling = false; }
  }
  start() {
    if (this.running) return;
    this.running = true;
    this.projectForge?.events?.on?.('changed', this.handler);
  }
  stop() {
    this.running = false;
    if (this.projectForge?.events?.off) this.projectForge.events.off('changed', this.handler);
    else this.projectForge?.events?.removeListener?.('changed', this.handler);
    this.handlers.clear();
  }
}
module.exports = { ProjectForgeAdapter };
