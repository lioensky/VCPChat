'use strict';

const { randomUUID } = require('node:crypto');
const { callBackendTool } = require('./vcpToolBridgeClient');
const { identity, validId, validReport, unwrap, proof, open } = require('./relay/protocol');
const { unpack } = require('./ledger');

const schema = `CREATE TABLE IF NOT EXISTS remote_bindings(
  entry_key TEXT PRIMARY KEY, id TEXT NOT NULL, generation INTEGER NOT NULL,
  binding TEXT NOT NULL UNIQUE, state TEXT NOT NULL, delivery TEXT, consumed TEXT, received_ms INTEGER
)`;
const active = ` FROM remote_bindings b JOIN entries e USING(entry_key)
  WHERE e.is_head=1 AND e.status='pending' AND b.state NOT IN ('conflict','settled')`;

class Remote {
  constructor(db, clock, bridge, settle) {
    Object.assign(this, { db, clock, bridge, settle });
    this.keys = identity();
    this.owner = db.get('installationId');
    this.registering = new Map();
    this.receiving = new Map();
  }
  async init() {
    await this.db.write(() => {
      this.db.db.exec(schema);
      if (!this.db.get('installationId')) this.db.set('installationId', randomUUID());
      this.owner = this.db.get('installationId');
    });
  }
  // Inside Track/rebind, never triggered by discovery of a chat placeholder.
  enroll(row) {
    if (row?.source !== 'AgentAssistant' || row.status !== 'pending' || !validId(row.external_id)) return;
    const reused = row.generation !== 1 || this.db.hasTombstone(row.external_id);
    this.db.run('INSERT OR IGNORE INTO remote_bindings(entry_key,id,generation,binding,state) VALUES(?,?,?,?,?)',
      row.entry_key, row.external_id, row.generation, randomUUID(), reused ? 'conflict' : 'new');
    if (reused) this.db.run('UPDATE entries SET timeout_at_ms=NULL WHERE entry_key=?', row.entry_key);
  }
  owns(key) { return this.db.one('SELECT 1 FROM remote_bindings WHERE entry_key=?', key); }
  localPending() {
    return this.db.one(`SELECT 1 FROM entries e WHERE source='AgentAssistant' AND is_head=1 AND status='pending'
      AND NOT EXISTS(SELECT 1 FROM remote_bindings b WHERE b.entry_key=e.entry_key) LIMIT 1`);
  }
  recover() {
    if (!this.db.live) return;
    for (const b of this.db.all('SELECT b.*' + active)) this.kick(b.id);
  }
  kick(id, wait = 0) {
    if (!this.db.live) return;
    const row = this.db.one('SELECT b.*' + active + ' AND b.id=?', id);
    if (row) this.clock.at('remote:' + row.binding, Date.now() + wait, () => this.register(row, wait));
  }
  async call(args) {
    return unwrap(await callBackendTool('FlowlockRelay', { ...args, v: 1, installationId: this.owner }, this.bridge));
  }
  register(b, delay = 0) {
    if (this.registering.has(b.binding)) return this.registering.get(b.binding);
    const p = this.registerOne(b, delay).finally(() => this.registering.delete(b.binding));
    this.registering.set(b.binding, p);
    return p;
  }
  async registerOne(b, delay) {
    const db = this.db;
    if (!db.live || !db.one('SELECT 1' + active + ' AND binding=?', b.binding)) return;
    let reply;
    try {
      reply = await this.call({ op: 'register', delegationId: b.id, bindingId: b.binding, generation: b.generation });
    } catch { reply = {}; }
    if (!this.clock.active || !db.live) return;
    if (reply.state === 'conflict') {
      await db.write(() => {
        if (!db.one('SELECT 1' + active + ' AND binding=?', b.binding)) return;
        db.run("UPDATE remote_bindings SET state='conflict' WHERE binding=?", b.binding);
        db.run('UPDATE entries SET timeout_at_ms=NULL WHERE entry_key=?', b.entry_key);
      });
      console.warn('[EventFlowlock] remote ownership conflict:', b.id);
      return 'conflict';
    }
    if (!['pending', 'ready'].includes(reply.state) || !reply.deliveryId) {
      if (!delay) console.warn('[EventFlowlock] registration deferred:', b.id, reply.state || 'offline');
      this.kick(b.id, Math.min(300000, Math.max(2000, delay * 2)));
      return;
    }
    this.clock.cancel('remote:' + b.binding);
    await db.write(() => db.run(`UPDATE remote_bindings SET state='registered',delivery=?
      WHERE binding=? AND state='new'`, reply.deliveryId, b.binding));
    return reply.state;
  }
  async deadline(row) {
    const b = this.db.one('SELECT * FROM remote_bindings WHERE entry_key=?', row.entry_key);
    if (!b || b.state === 'conflict') return;
    if (await this.register(b) === 'pending' && this.db.live) return true;
    // No proof of an active, overdue job: do not dispatch a replacement.
    await this.db.write(() => this.db.run(`UPDATE entries SET timeout_at_ms=? WHERE entry_key=?
      AND status='pending' AND timeout_at_ms<=?`, Date.now() + 300000, row.entry_key, Date.now()));
  }
  handle(a) {
    if (a.v !== 1 || typeof a.bindingId !== 'string') return {};
    const b = this.db.one('SELECT * FROM remote_bindings WHERE binding=?', a.bindingId);
    if (!b) return {};
    const row = this.db.entry(b.id);
    const revoked = !b.consumed && (row?.entry_key !== b.entry_key || row.status !== 'pending' || b.state === 'conflict');
    if (a.command === '_FlowlockProbe') {
      if (typeof a.challenge !== 'string' || a.challenge.length !== 36) return {};
      return { v: 1, bindingId: b.binding, challenge: a.challenge, delegationId: b.id,
        generation: b.generation, installationId: this.owner, pub: this.keys.pub, revoked, paused: !this.db.live };
    }
    if (a.installationId !== this.owner || a.delegationId !== b.id || typeof a.attempt !== 'string' ||
        typeof a.deliveryId !== 'string' || (b.delivery && b.delivery !== a.deliveryId)) return {};
    const ack = disposition => ({ v: 1, installationId: this.owner, bindingId: b.binding,
      deliveryId: a.deliveryId, attempt: a.attempt, disposition });
    if (b.consumed === a.deliveryId) return ack('duplicate');
    if (revoked) return ack('stale');
    if (!this.db.live || this.receiving.has(b.binding)) return ack('retry');
    const p = this.receive(a, b, row).then(done => ack(done ? 'committed' : 'retry'), () => ack('retry'))
      .finally(() => this.receiving.delete(b.binding));
    this.receiving.set(b.binding, p);
    return p;
  }
  async receive(a, b, row) {
    const key = this.keys.shared(a.pub, a.attempt);
    const reply = await this.call({ op: 'lookup', bindingId: b.binding, delegationId: b.id, deliveryId: a.deliveryId,
      proof: proof(key, a.deliveryId), attempt: a.attempt });
    if (!this.clock.active || !this.db.live || reply.state !== 'ready' || reply.deliveryId !== a.deliveryId) return false;
    const report = open(key, reply.packet);
    if (!validReport(report, b.id)) return false;
    const item = unpack(row);
    const status = { Succeed: item.requireDeliveryConfirm ? 'worker_completed' : 'completed',
      Failed: 'failed', Cancelled: 'cancelled', Stopped: 'interrupted' }[report.status];
    return this.settle({ entryKey: b.entry_key, generation: b.generation, eventId: a.deliveryId,
      source: 'AgentAssistant', delegationId: b.id, topicId: row.topic_id, workerAgent: item.workerAgent,
      agentName: item.agentName, coordinatorAgent: item.coordinatorAgent, senderName: item.senderName,
      status, payload: report.message, lastError: status === 'failed' || status === 'interrupted' ? report.status : null,
      resultRef: { source: 'FlowlockRelay', requestId: b.id, deliveryId: a.deliveryId, status: report.status,
        verifiedAt: new Date().toISOString() } }, b.binding);
  }
}
module.exports = { Remote };
