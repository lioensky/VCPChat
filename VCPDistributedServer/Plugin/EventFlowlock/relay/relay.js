'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const Database = require('better-sqlite3');
const { validId, validReport, terminal, unwrap, identity, proof, seal } = require('./protocol');

const names = ['MacEventFlowlock', 'EventFlowlock'];
const live = "state IN ('waiting','ready','sending','conflict')";
const waiting = { v: 1, state: 'unavailable' };

class Relay {
  constructor(manager, { dir, file, resultPath, assertSafePath, archiveDir, backoff = 1500 }) {
    Object.assign(this, { manager, dir, resultPath, assertSafePath, archiveDir, backoff });
    this.keys = identity();
    this.requests = new Map();
    this.work = new Map();
    this.db = new Database(file, { timeout: 0 });
    this.db.pragma('journal_mode=WAL');
    this.db.pragma('synchronous=FULL');
    this.db.exec(`CREATE TABLE IF NOT EXISTS claims (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, binding TEXT UNIQUE NOT NULL, generation INTEGER NOT NULL,
      tool TEXT NOT NULL, delivery TEXT UNIQUE NOT NULL, state TEXT NOT NULL, attempt TEXT,
      tries INTEGER DEFAULT 0, due INTEGER, saved INTEGER, acknowledged INTEGER);
      CREATE INDEX IF NOT EXISTS deadlines ON claims(due) WHERE due IS NOT NULL;
      UPDATE claims SET state='ready',due=NULL,attempt=NULL WHERE state='sending';`);
    this.changed = e => {
      if (this.refresh || !['distributed_register','distributed_unregister'].includes(e?.reason)) return;
      // Short-lived bridge connections never advertise tools.
      if (e.reason === 'distributed_unregister' && !e.pluginNames?.some(n => names.includes(n))) return;
      this.refresh = setImmediate(() => {
        this.refresh = null;
        if (!this.closed && !this.manager.webSocketServer) return;
        this.recover();
      });
    };
    manager.on('tools_changed', this.changed);
    this.watch();
  }
  row(id) { return this.db.prepare('SELECT * FROM claims WHERE id=?').get(id); }
  watch() {
    if (this.closed) return;
    const retry = () => {
      if (this.closed) return;
      this.watcher?.close();
      clearTimeout(this.reopen);
      this.reopen = setTimeout(() => this.watch(), 2000);
      this.reopen.unref();
    };
    try {
      this.watcher = fs.watch(this.dir, { persistent: false }, (_, name) => {
        if (!name) return this.recover();
        const id = /^AgentAssistant-(aa-delegation-[\da-f-]+)\.json$/i.exec(name)?.[1];
        if (validId(id) && this.row(id)?.state === 'waiting') this.kick(id);
      });
      this.watcher.on('error', retry);
      this.recover();
    } catch { retry(); }
  }
  recover() {
    if (this.closed) return;
    for (const { id } of this.db.prepare('SELECT id FROM claims WHERE ' + live).all()) this.kick(id);
  }
  async result(id) {
    const detail = this.manager.getServiceModule('AgentAssistant')?.getDelegationDetail?.(id);
    const file = this.resultPath(this.dir, 'AgentAssistant', id);
    try {
      await this.assertSafePath(this.dir, file);
      const report = JSON.parse(await fs.promises.readFile(file, 'utf8'));
      if (!validReport(report, id) || (detail && detail.completionStatus !== report.status)) return waiting;
      return { state: 'ready', report };
    } catch (e) {
      if (e.code !== 'ENOENT') return waiting;
    }
    if (!detail || detail.id !== id) return { state: 'not_found' };
    if (!detail.completionStatus) return { state: 'pending' };
    // A failed HTTP callback can leave only the official final snapshot and archive.
    // Trust the snapshot for status, never infer success from report prose.
    const archive = detail.archivePath;
    if (!terminal.includes(detail.completionStatus) || !archive || path.dirname(archive) !== this.archiveDir ||
        !archive.endsWith('_' + id + '.md')) return waiting;
    await this.assertSafePath(this.archiveDir, archive);
    const raw = await fs.promises.readFile(archive, 'utf8');
    const sep = '\n## 最终执行结果\n\n';
    if (!raw.startsWith('# 委托任务归档报告: ' + id + '\n') || !raw.includes(sep)) return waiting;
    const report = { pluginName: 'AgentAssistant', requestId: id, status: detail.completionStatus,
      message: raw.slice(raw.indexOf(sep) + sep.length).replace(/\n$/, '') };
    return validReport(report, id) ? { state: 'ready', report } : waiting;
  }
  async resolve(binding, id, generation) {
    const ws = this.manager.webSocketServer;
    const peers = (ws?.getDistributedServerSnapshot() || []).filter(p => p.connected)
      .flatMap(p => names.filter(tool => p.tools.includes(tool)).map(tool => ({ tool, peer: p.serverId })));
    const replies = await Promise.all(peers.map(async ({ peer, tool }) => {
      const challenge = randomUUID();
      try {
        const reply = unwrap(await ws.executeDistributedTool(peer, tool,
          { command: '_FlowlockProbe', v: 1, bindingId: binding, challenge }, 5000));
        if (reply.challenge === challenge && reply.bindingId === binding && reply.delegationId === id &&
            reply.generation === generation && reply.installationId && reply.pub) return { ...reply, peer, tool };
      } catch { return { uncertain: true }; }
    }));
    const matches = replies.filter(r => r && !r.uncertain);
    if (matches.length > 1) return { conflict: true };
    if (replies.some(r => r?.uncertain)) return null;
    return matches[0];
  }
  async call(a) {
    const { delegationId: id, bindingId: b, generation, installationId: owner } = a;
    if (this.closed || a.v !== 1 || !validId(id) || typeof b !== 'string' || b.length !== 36) return waiting;
    if (a.op === 'lookup') {
      const current = this.requests.get(a.attempt);
      if (!current || current.id !== id || current.binding !== b || current.delivery !== a.deliveryId ||
          current.owner !== owner || a.proof !== proof(current.key, current.delivery)) return waiting;
      this.requests.delete(a.attempt);
      return { v: 1, state: 'ready', deliveryId: current.delivery, packet: seal(current.key, current.report) };
    }
    if (a.op !== 'register' || !Number.isSafeInteger(generation) || typeof owner !== 'string') return waiting;
    const endpoint = await this.resolve(b, id, generation);
    if (endpoint?.conflict) return { v: 1, state: 'ambiguous' };
    if (endpoint?.installationId !== owner) return waiting;
    const result = await this.result(id);
    if (this.closed) return waiting;
    if (generation !== 1) return { v: 1, state: 'conflict' };
    if (!['pending', 'ready'].includes(result.state)) return { v: 1, state: result.state };
    this.db.prepare(`INSERT OR IGNORE INTO claims(id,owner,binding,generation,tool,delivery,state)
      VALUES(?,?,?,?,?,?,'waiting')`).run(id, owner, b, generation, endpoint.tool, randomUUID());
    const row = this.row(id);
    if (row?.owner !== owner || row.binding !== b || row.generation !== generation || row.state === 'revoked')
      return { v: 1, state: 'conflict' };
    if (result.state === 'ready' && row.state !== 'acked') this.kick(id);
    return { v: 1, state: result.state, deliveryId: row.delivery };
  }
  kick(id) {
    if (this.closed) return;
    const old = this.work.get(id);
    if (old) { old.dirty = true; return; }
    const work = {};
    this.work.set(id, work);
    work.done = Promise.resolve().then(async () => {
      do {
        work.dirty = false;
        try { await this.send(id); }
        catch (e) {
          console.warn('[FlowlockRelay]', id, e.code || e.name);
          if (!this.closed) this.retry(this.row(id));
        }
      } while (!this.closed && work.dirty);
    }).finally(() => { this.work.delete(id); this.arm(); });
  }
  retry(row) {
    if (!row || this.closed) return;
    const delay = Math.min(300000, this.backoff * 2 ** Math.min(8, row.tries));
    this.db.prepare(`UPDATE claims SET state='ready',attempt=NULL,tries=tries+1,due=? WHERE id=? AND ` + live)
      .run(Date.now() + delay, row.id);
  }
  arm() {
    clearTimeout(this.timer);
    if (this.closed) return;
    const due = this.db.prepare('SELECT min(due) t FROM claims WHERE due IS NOT NULL').get().t;
    if (due == null) { this.timer = null; return; }
    this.timer = setTimeout(() => {
      const rows = this.db.prepare('SELECT id FROM claims WHERE due<=?').all(Date.now());
      for (const r of rows) this.kick(r.id);
      if (!rows.length) this.arm();
    }, Math.max(10, due - Date.now()));
    this.timer.unref();
  }
  async send(id) {
    const r = this.row(id);
    if (!r || ['acked', 'revoked'].includes(r.state)) return;
    const result = await this.result(id);
    if (this.closed) return;
    if (result.state === 'unavailable') {
      if (r.tries < 5) return this.retry(r);
      this.db.prepare("UPDATE claims SET state='waiting',due=NULL WHERE id=?").run(id);
      return;
    }
    if (result.state !== 'ready') {
      if (r.due != null) this.db.prepare("UPDATE claims SET state='waiting',due=NULL WHERE id=?").run(id);
      return;
    }
    const endpoint = await this.resolve(r.binding, id, r.generation);
    if (this.closed) return;
    if (endpoint === null) return this.retry(r);
    if (!endpoint || endpoint.installationId !== r.owner || endpoint.tool !== r.tool) {
      const state = !endpoint ? 'ready' : 'conflict';
      this.db.prepare('UPDATE claims SET state=?,due=NULL,saved=coalesce(saved,?) WHERE id=? AND (state<>? OR due IS NOT NULL)')
        .run(state, Date.now(), id, state);
      return;
    }
    if (endpoint.paused) {
      this.db.prepare("UPDATE claims SET state='ready',due=NULL WHERE id=? AND (state<>'ready' OR due IS NOT NULL)").run(id);
      return;
    }
    if (endpoint.revoked) {
      this.db.prepare("UPDATE claims SET state='revoked',due=NULL WHERE id=?").run(id);
      return;
    }
    const attempt = randomUUID();
    const key = this.keys.shared(endpoint.pub, attempt);
    const frame = { v: 1, command: '_ReceiveDelegationResult', attempt, pub: this.keys.pub, installationId: r.owner,
      bindingId: r.binding, deliveryId: r.delivery, delegationId: id };
    this.db.prepare(`UPDATE claims SET state='sending',attempt=?,due=?,saved=coalesce(saved,?) WHERE id=?`)
      .run(attempt, Date.now() + 25000, Date.now(), id);
    this.requests.set(attempt, { ...r, key, report: result.report });
    let ack;
    try {
      ack = unwrap(await this.manager.webSocketServer.executeDistributedTool(endpoint.peer, endpoint.tool, frame, 22000));
    } finally { this.requests.delete(attempt); }
    if (this.closed) return;
    if (ack.bindingId !== r.binding || ack.deliveryId !== r.delivery || ack.installationId !== r.owner ||
        ack.attempt !== attempt || !['committed','duplicate','stale'].includes(ack.disposition)) return this.retry(r);
    this.db.prepare('UPDATE claims SET state=?,due=NULL,attempt=NULL,acknowledged=? WHERE id=? AND attempt=?')
      .run(ack.disposition === 'stale' ? 'revoked' : 'acked', Date.now(), id, attempt);
  }
  async stop() {
    this.closed = true;
    this.manager.off('tools_changed', this.changed);
    clearImmediate(this.refresh);
    clearTimeout(this.timer);
    clearTimeout(this.reopen);
    this.watcher?.close();
    await Promise.allSettled([...this.work.values()].map(w => w.done));
    this.requests.clear();
    this.db.close();
  }
}
module.exports = { Relay };
