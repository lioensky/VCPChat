'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const { readJson, stat, stamp } = require('../watch');
const { key, unpack } = require('../ledger');
const { topicFor } = require('./agentAssistantAdapter');
const { Coalescer } = require('../clock');

class HumanInterventionListener {
  constructor({ ledger, routing, userDataDir = path.resolve(__dirname, '../../../../AppData/UserData'), pollIntervalMs = 1500, topicHistoryResolver } = {}) {
    Object.assign(this, { ledger, routing, userDataDir, pollIntervalMs, topicHistoryResolver });
    this.files = new Coalescer();
    this.committed = new Map();
  }
  async _resolve(topicId) {
    if (this.topicHistoryResolver) return this.topicHistoryResolver(topicId);
    if (path.basename(topicId) !== topicId || /[\\/]/.test(topicId)) return null;
    const owners = await fs.readdir(this.userDataDir, { withFileTypes: true }).catch(() => []);
    const matches = [];
    for (const owner of owners) {
      if (!owner.isDirectory()) continue;
      const candidate = path.join(this.userDataDir, owner.name, 'topics', topicId, 'history.json');
      if ((await fs.stat(candidate).catch(() => null))?.isFile()) matches.push(candidate);
    }
    // Ambiguous ownership must not choose an arbitrary conversation.
    return matches.length === 1 ? matches[0] : null;
  }
  _messageKey(message) {
    return String(message?.id || message?.messageId || crypto.createHash('sha256').update(JSON.stringify([message?.timestamp || null, message?.role || null, message?.content || ''])).digest('hex'));
  }
  _parseTimestamp(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value !== 'string' || !value.trim()) return null;
    const text = value.trim();
    const timestamp = /^\d+$/.test(text) ? Number(text) : Date.parse(text);
    return Number.isFinite(timestamp) ? timestamp : null;
  }

  ownerScope(topicId, entry) {
    if (this.topicHistoryResolver || !entry?.owner_id || entry.topic_id !== topicId) return null;
    return topicFor(entry.owner_id, topicId).scope;
  }
  async snapshot(topicId, force = true, received, expected = received?.scope ?? null) {
    let file;
    if (expected && !this.topicHistoryResolver) {
      const [, owner] = JSON.parse(expected);
      const segment = name => name && name !== '.' && name !== '..' && !/[\\/]/.test(name);
      if (!segment(owner) || !segment(topicId) || topicFor(owner, topicId).scope !== expected) return;
      file = path.join(this.userDataDir, owner, 'topics', topicId, 'history.json');
    } else file = await this._resolve(topicId);
    if (!file) return;
    const owner = path.basename(path.resolve(file, '../../..'));
    const scope = this.topicHistoryResolver ? key('custom', path.resolve(file), topicId) : topicFor(owner, topicId).scope;
    if (expected && scope !== expected) return;
    const cached = received?.file === file && received.record;
    const current = cached?.stat || await stat(file);
    if (!current || (!force && this.committed.get(scope) === stamp(current))) return;
    const doc = cached || await readJson(file, current);
    if (!Array.isArray(doc?.value)) return;
    const users = doc.value.filter(m => m?.role === 'user');
    const ids = users.map(m => this._messageKey(m));
    return { topicId, scope, expected, users, ids, version: doc.stamp, baseline: { count: doc.value.length, at: Date.now(), tail: ids.slice(-5) } };
  }
  tasks(topicId) {
    return this.ledger.active().filter(t => (t.topicId || t.context?.topicId) === topicId);
  }
  async prepare(topicId, entry) {
    const snap = await this.snapshot(topicId, true, null, this.ownerScope(topicId, entry));
    if (snap && this.tasks(topicId).length) await this.consume(snap);
    return snap;
  }
  bind(task, snap) {
    if (!snap) return;
    task.topicKey = snap.scope;
    task.baseline = snap.baseline;
    if (!this.tasks(snap.topicId).some(t => t.topicKey === snap.scope)) this.ledger.baseline(snap.scope, snap.ids);
  }
  poll(topic, force = true, received) {
    if (!this.ledger.live) return Promise.resolve();
    if (received?.scope) return this.pollPath(topic, received.scope, force, received);
    const paths = new Map();
    for (const task of this.ledger.active()) {
      const id = task.topicId || task.context?.topicId;
      if (!id || (topic && topic !== id)) continue;
      const scope = task.topicKey || this.ownerScope(id, this.ledger.entry(task.delegationId));
      paths.set(scope || key(null, id), { id, scope });
    }
    return Promise.all([...paths.values()].map(({ id, scope }) => this.pollPath(id, scope, force)));
  }
  pollPath(id, scope, force, received) {
    return this.files.run(scope || key(null, id), force, async forced => {
      const snap = await this.snapshot(id, forced, received, scope);
      if (snap && await this.consume(snap)) this.committed.set(snap.scope, snap.version);
    });
  }
  async consume({ scope, topicId, ids, users, baseline, expected }) {
    const db = this.ledger;
    if (!db.live) return;
    // Only a unique path lookup may resolve an entry for which we have no owner.
    const canBind = t => !t.topicKey && this.ownerScope(topicId, db.entry(t.delegationId)) === expected;
    if (this.tasks(topicId).some(canBind)) {
      await db.write(() => {
        const legacy = db.get(key('legacy-human', topicId));
        const current = this.tasks(topicId).filter(t => t.topicKey === scope || canBind(t));
        if (!current.some(t => !t.topicKey) || !db.live) return;
        if (!current.some(t => t.topicKey === scope)) {
          // No stable history was available at Track. Only dated post-Track input is provably new.
          const prior = legacy || ids.filter((_, i) => {
            const at = this._parseTimestamp(users[i].timestamp);
            return at === null || at < current[0].createdAt;
          });
          db.baseline(scope, prior);
        }
        for (const t of current) if (!t.topicKey) db.putTask({ ...t, topicKey: scope, baseline });
      });
    }
    const seen = db.seen(scope);
    const ignored = [];
    for (let i = 0; i < ids.length; i++) {
      if (seen.has(ids[i])) continue;
      const task = unpack(db.one(`SELECT data_json FROM tasks WHERE topic_key=? AND status NOT IN ('CLOSED','FUSED')
        ORDER BY queue_order LIMIT 1`, scope));
      if (!task) break;
      if (!db.live || task.paused) return false;
      const msg = users[i];
      const at = this._parseTimestamp(msg.timestamp);
      seen.add(ids[i]);
      if (typeof msg.content !== 'string' || !msg.content.trim() || (at !== null && at < task.createdAt)) {
        ignored.push(ids[i]);
        continue;
      }
      const result = await this.routing.user(msg.content, { topicId, at: at ?? Date.now() }, { scope, id: ids[i], taskId: task.taskId });
      if (result?.reason === 'task_paused') return false;
    }
    if (ignored.length) await db.write(() => {
      for (const id of ignored) db.run('INSERT OR IGNORE INTO human_seen VALUES(?,?)', scope, id);
      db.compactHuman(scope);
    });
    return true;
  }
  stop() { return this.files.drain(); }
}
module.exports = { HumanInterventionListener };
