'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const STATUSES = new Set([
  'pending',
  'worker_completed',
  'review_pending',
  'delivered',
  'completed',
  'failed',
  'timeout',
  'cancelled',
  'interrupted',
  'exhausted',
  'deferred_expired',
]);
const ARCHIVABLE_STATUSES = new Set(['delivered', 'completed', 'cancelled', 'exhausted', 'deferred_expired']);
const DEFAULT_PATH = path.resolve(__dirname, '..', '..', '..', 'AppData', 'EventFlowlock', 'ledger.json');
const Database = require('better-sqlite3');
const { schema, earliest, acknowledge } = require('./schema');
const { setTimeout: wait } = require('node:timers/promises');

function extractTailSummary(rawText, maxChars = 400) {
  const limit = Math.max(60, Number(maxChars) || 400);
  const originalText = String(rawText ?? '').replace(/\r\n/g, '\n').trim();
  if (!originalText) return '';
  const withoutProtocolNoise = originalText
    .replace(/<<<\[ROLE_DIVIDE_USER\]>>>[\s\S]*?<<<\[END_ROLE_DIVIDE_USER\]>>>/gi, '')
    .replace(/<<<\[VCP_TOOL_BATCH_START[^\]]*\]>>>[\s\S]*?<<<\[VCP_TOOL_BATCH_END[^\]]*\]>>>/gi, '')
    .trim();
  const text = withoutProtocolNoise || originalText;
  if (text.length <= limit) return text;
  const lines = text.split('\n').map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const VERDICT_LINE_RE = /(VERDICT:|放行判定|APPROVE|REQUEST_CHANGES|结论)/i;
  const verdictLines = lines.filter(line => VERDICT_LINE_RE.test(line));
  const otherKeyLines = lines.filter(line => !VERDICT_LINE_RE.test(line) && /(PASS|FAIL|exit\s*=?\s*\d+|摘要|交付|路径|文件|error|timeout)/i.test(line));
  const tailLines = lines.slice(-6);
  const selected = [];
  const seen = new Set();
  let used = 0;
  const appendWithBudget = candidates => {
    for (const line of candidates) {
      if (!line || seen.has(line)) continue;
      const sep = selected.length > 0 ? 3 : 0;
      const remaining = limit - used - sep;
      if (remaining <= 6) break;
      seen.add(line);
      const piece = line.length <= remaining ? line : `${line.slice(0, Math.max(3, remaining - 3))}...`;
      selected.push(piece);
      used += sep + piece.length;
    }
  };
  // Reserve budget for verdict/conclusion lines first so long trailing text never truncates them.
  appendWithBudget(verdictLines.slice(-2));
  appendWithBudget(otherKeyLines.slice(-3));
  appendWithBudget(tailLines.slice().reverse());
  if (selected.length > 0) return selected.join(' | ');
  return `${text.slice(0, limit - 3)}...`;
}

function normalizeIdentityFields(entry = {}, old = null) {
  const merged = { ...old, ...entry };
  const coordinator = merged.coordinatorAgent || merged.agentName || null;
  const agentName = merged.agentName || coordinator || null;
  return {
    coordinatorAgent: coordinator,
    workerAgent: merged.workerAgent || null,
    senderName: merged.senderName || null,
    agentName,
  };
}

const json = JSON.stringify;
const unpack = row => row && JSON.parse(row.data_json);
const terminal = task => task && ['CLOSED', 'FUSED'].includes(task.status);
const nowISO = () => new Date().toISOString();
const key = (...parts) => json(parts);

class EventLedger {
  constructor(options = {}) {
    this.filePath = options.filePath || options.path || process.env.EVENT_FLOWLOCK_LEDGER_PATH || DEFAULT_PATH;
    this.dbPath = this.filePath + '.v4.sqlite';
    this.fs = { ...fs, ...options.fsOps };
    this.bakPath = this.filePath + '.bak';
    this.lockTimeoutMs = options.lockTimeoutMs ?? 10000;
    this.statements = new Map();
    this.lastRecovery = null;
    this.aaTimeout = options.timeoutMs || 900000;
  }

  statement(sql) {
    if (!this.statements.has(sql)) this.statements.set(sql, this.db.prepare(sql));
    return this.statements.get(sql);
  }
  one(sql, ...params) { return this.statement(sql).get(...params); }
  all(sql, ...params) { return this.statement(sql).all(...params); }
  run(sql, ...params) { return this.statement(sql).run(...params).changes; }

  async retry(fn) {
    const until = Date.now() + this.lockTimeoutMs;
    for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
      try { return fn(); }
      catch (error) {
        if (!error.code?.startsWith('SQLITE_BUSY') || Date.now() >= until) throw error;
        await wait(delay);
      }
    }
  }
  // Synchronous transaction bodies only. A busy writer yields to Electron rather than sleeping in SQLite.
  async write(fn) {
    const { result, changed } = await this.retry(() => {
      const before = this.changes;
      const result = this.transaction(fn);
      return { result, changed: this.changes !== before };
    });
    // Never retry a committed write because a post-commit subscriber failed.
    if (changed) this.changed?.();
    return result;
  }
  get changes() { return this.one('SELECT total_changes() AS n').n; }

  async load({ snapshot = true } = {}) {
    if (this.db?.open) return snapshot ? this.snapshot() : undefined;
    await this.fs.mkdir(path.dirname(this.filePath), { recursive: true });
    this.db = new Database(this.dbPath, { timeout: 0 });
    try {
      this.db.pragma('foreign_keys=ON');
      const mode = await this.retry(() => this.db.pragma('journal_mode=WAL', { simple: true }));
      if (mode !== 'wal') throw new Error('SQLite WAL is unavailable at the configured ledger path');
      this.db.pragma('synchronous=FULL');
      this.transaction = this.db.transaction(fn => {
        const value = fn();
        if (value?.then) throw new Error('Async work in ledger transaction');
        return value;
      }).immediate;
      const version = () => this.db.pragma('user_version', { simple: true });
      if (version() === 0) {
        const { readLegacy, migrate } = require('./migrate');
        const legacy = await readLegacy(this);
        await this.write(() => {
          if (version() !== 0) return;
          this.db.exec(schema);
          migrate(this, legacy);
          this.db.pragma('user_version=4');
        });
      }
      if (version() !== 4) throw new Error('Unsupported EventFlowlock database version');
      if (!this.get('jobsSchema')) await this.write(() => {
        this.db.exec(require('./schema').jobs);
        this.set('jobsSchema', 1);
      });
      if (snapshot) return this.snapshot();
    } catch (error) {
      this.db.close();
      this.statements.clear();
      throw error;
    }
  }

  async enter() {
    return this.write(() => {
      for (const { pid } of this.all('SELECT pid FROM runtimes')) {
        try { process.kill(pid, 0); }
        catch (e) { if (e.code === 'ESRCH') this.run('DELETE FROM runtimes WHERE pid=?', pid); }
      }
      const first = !this.one('SELECT 1 FROM runtimes');
      this.run('INSERT OR IGNORE INTO runtimes VALUES (?)', process.pid);
      // Rebuild local seats only on a cold start. In-flight plans still own their revision.
      if (first && this.live) this.run(`UPDATE tasks SET rev=rev+1,status='QUEUED',
        data_json=json_set(data_json,'$.status','QUEUED')
        WHERE status='RUNNING' AND paused=0 AND NOT EXISTS(
          SELECT 1 FROM outbox o WHERE o.task_id=tasks.task_id AND o.action IN ('route','dispatch')
          AND o.state NOT IN ('acked','cancelled'))`);
      this.entered = true;
      return first;
    });
  }
  async close() {
    if (!this.db?.open) return;
    this.changed = null;
    try {
      if (this.entered) await this.write(() => this.run('DELETE FROM runtimes WHERE pid=?', process.pid));
      // A reader can prevent truncation. The committed WAL is still valid.
      try {
        const [result] = this.db.pragma('wal_checkpoint(TRUNCATE)');
        this.checkpointBusy = result?.busy !== 0;
      } catch (error) {
        if (!/^SQLITE_(BUSY|LOCKED)(_|$)/.test(error.code)) throw error;
        this.checkpointBusy = true;
      }
    } finally {
      this.entered = false;
      this.statements.clear();
      this.db.close();
    }
  }

  get(name, fallback) {
    const row = this.one('SELECT value_json FROM settings WHERE key=?', name);
    return row ? JSON.parse(row.value_json) : fallback;
  }
  set(name, value) {
    this.run(`INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json
      WHERE value_json<>excluded.value_json`, name, json(value));
  }
  get enabled() { return this.get('enabled', true); }
  get shadowMode() { return this.get('shadowMode', false); }
  get live() { return this.enabled && !this.shadowMode; }
  setEnabled(value) { return this.write(() => this.set('enabled', !!value)); }
  setShadowMode(value) { return this.write(() => this.set('shadowMode', !!value)); }
  nextDue() { return this.one(earliest).next_ms; }

  status() {
    const counts = {};
    for (const row of this.all('SELECT status,count(*) AS n FROM entries WHERE is_head=1 GROUP BY status')) counts[row.status] = row.n;
    const tasks = {};
    for (const row of this.all('SELECT status,count(*) AS n FROM tasks GROUP BY status')) tasks[row.status] = row.n;
    const total = obj => Object.values(obj).reduce((n, x) => n + x, 0);
    return {
      enabled: this.enabled, shadowMode: this.shadowMode, total: total(counts),
      pending: counts.pending || 0, delivered: counts.delivered || 0,
      interrupted: counts.interrupted || 0, deferredExpired: counts.deferred_expired || 0,
      reviewPending: (counts.worker_completed || 0) + (counts.review_pending || 0),
      tombstones: this.one('SELECT count(*) AS n FROM tombstones').n,
      taskStats: { total: total(tasks), queued: tasks.QUEUED || 0, running: tasks.RUNNING || 0,
        pendingFinalAcceptance: tasks.PENDING_FINAL_ACCEPTANCE || 0, fused: tasks.FUSED || 0, closed: tasks.CLOSED || 0 }
    };
  }

  entry(id) { return this.one('SELECT * FROM entries WHERE external_id=? AND is_head=1', id); }
  item(id) { return unpack(this.entry(id)); }
  getPending(source) {
    return (source ? this.all("SELECT data_json FROM entries WHERE is_head=1 AND status='pending' AND source=?", source)
      : this.all("SELECT data_json FROM entries WHERE is_head=1 AND status='pending'")).map(unpack);
  }
  hasTombstone(id, eventId) {
    const row = this.one('SELECT event_id FROM tombstones WHERE external_id=? ORDER BY generation DESC LIMIT 1', id);
    return !!row && (!eventId || !row.event_id || row.event_id === eventId);
  }

  put(input, { bind = false, fresh = false } = {}) {
    if (!input?.id) throw new TypeError('entry.id is required');
    const old = this.entry(input.id);
    const prev = fresh ? null : unpack(old);
    if (old && fresh) {
      this.cancelEffects(old);
      this.run('UPDATE entries SET is_head=0,bound=0,timeout_at_ms=NULL WHERE entry_key=?', old.entry_key);
    }
    const item = { source: 'AgentAssistant', topicId: null, status: 'pending', retryCount: 0, maxRetries: 2,
      createdAt: nowISO(), payload: null, resultRef: null, lastError: null, ...prev, ...input, ...normalizeIdentityFields(input, prev) };
    if (!STATUSES.has(item.status)) throw new TypeError('Invalid status: ' + item.status);
    const bound = bind || (prev && old.bound && old.task_id === item.taskId);
    if (prev && json(prev) === json(item) && !!old.bound === !!bound) return prev;
    if (prev || !item.updatedAt) item.updatedAt = nowISO();
    const gen = prev ? old.generation : this.one('SELECT coalesce(max(generation),0)+1 AS n FROM entries WHERE external_id=?', item.id).n;
    const due = item.source === 'AgentAssistant' && item.status === 'pending'
      ? (Date.parse(item.createdAt) || Date.now()) + (Number(item.timeoutMs) || this.aaTimeout) : null;
    if (bind && item.taskId) {
      this.unbind(item.taskId, item.id);
    }
    this.run(`INSERT INTO entries(entry_key,source,external_id,generation,task_id,project_id,owner_type,owner_id,topic_id,
      is_head,bound,status,created_ms,updated_ms,data_json,timeout_at_ms)
      VALUES(?,?,?,?,?,?,?,?,?,1,?,?,?,?,?,?)
      ON CONFLICT(entry_key) DO UPDATE SET rev=rev+1,source=excluded.source,task_id=excluded.task_id,
      project_id=excluded.project_id,owner_type=excluded.owner_type,owner_id=excluded.owner_id,topic_id=excluded.topic_id,
      bound=excluded.bound,status=excluded.status,updated_ms=excluded.updated_ms,data_json=excluded.data_json,
      timeout_at_ms=excluded.timeout_at_ms`, key(item.id, gen), item.source, item.id, gen, item.taskId ?? null, item.projectId ?? null,
    item.ownerType ?? null, item.ownerId ?? null, item.topicId, Number(!!bound), item.status,
    Date.parse(item.createdAt) || Date.now(), Date.parse(item.updatedAt) || Date.now(), json(item), due);
    return item;
  }
  upsert(entry) { return this.write(() => this.put(entry)); }

  markStatus(id, status, details = {}, { expectedStatuses } = {}) {
    return this.write(() => {
      const old = this.item(id);
      if (!old || (expectedStatuses && !expectedStatuses.includes(old.status))) return null;
      return this.put({ id, ...details, status });
    });
  }
  project(id) { return unpack(this.one('SELECT data_json FROM projects WHERE project_id=?', id)); }
  saveProject(id, meta, due = null) {
    this.run(`INSERT INTO projects(project_id,grace_due_ms,data_json) VALUES (?,?,?)
      ON CONFLICT(project_id) DO UPDATE SET rev=rev+1,grace_due_ms=excluded.grace_due_ms,data_json=excluded.data_json
      WHERE grace_due_ms IS NOT excluded.grace_due_ms OR data_json<>excluded.data_json`, id, due, json(meta));
  }

  unbind(taskId, except = '') {
    const row = this.one('SELECT * FROM entries WHERE task_id=? AND bound=1 AND external_id<>?', taskId, except);
    if (!row) return;
    if (row.status === 'pending') this.put({ id: row.external_id, status: 'cancelled', lastError: 'binding_released' });
    this.run('UPDATE entries SET bound=0,timeout_at_ms=NULL WHERE entry_key=?', row.entry_key);
  }
  taskRow(id) { return this.one('SELECT * FROM tasks WHERE task_id=?', id); }
  task(id) { return unpack(this.taskRow(id)); }
  active() { return this.all("SELECT data_json FROM tasks WHERE status NOT IN ('CLOSED','FUSED') ORDER BY queue_order").map(unpack); }
  putTask(task) {
    this.run(`INSERT INTO tasks(task_id,status,step_seq,paused,created_ms,queue_order,topic_key,baseline_count,baseline_ts_ms,anchors_json,data_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET status=excluded.status,step_seq=excluded.step_seq,
      rev=rev+1,paused=excluded.paused,topic_key=excluded.topic_key,baseline_count=excluded.baseline_count,
      baseline_ts_ms=excluded.baseline_ts_ms,anchors_json=excluded.anchors_json,data_json=excluded.data_json
      WHERE data_json<>excluded.data_json`,
    task.taskId, task.status, task.stepSeq || 0, Number(!!task.paused), task.createdAt || Date.now(), task._order || 0,
    task.topicKey ?? null, task.baseline?.count ?? null, task.baseline?.at ?? null, json(task.baseline?.tail ?? null), json(task));
    if (terminal(task)) {
      this.unbind(task.taskId);
      if (task.topicKey) this.compactHuman(task.topicKey);
    }
  }

  seen(topicKey) {
    const base = this.one('SELECT user_base_json FROM topic_marks WHERE topic_key=?', topicKey)?.user_base_json;
    const seen = new Set(base ? JSON.parse(base) : []);
    for (const { message_key } of this.all('SELECT message_key FROM human_seen WHERE topic_key=?', topicKey)) seen.add(message_key);
    return seen;
  }
  baseline(topicKey, ids) {
    const encoded = json([...new Set([...this.seen(topicKey), ...ids])]);
    this.run(`INSERT INTO topic_marks VALUES(?,'',?,?) ON CONFLICT(topic_key) DO UPDATE
      SET user_base_json=excluded.user_base_json WHERE user_base_json IS NOT excluded.user_base_json`, topicKey, Date.now(), encoded);
    this.run('DELETE FROM human_seen WHERE topic_key=?', topicKey);
  }
  compactHuman(topicKey) {
    if (this.one("SELECT 1 FROM tasks WHERE topic_key=? AND status NOT IN ('CLOSED','FUSED') LIMIT 1", topicKey)) return;
    if (this.one('SELECT 1 FROM human_seen WHERE topic_key=? LIMIT 1', topicKey)) this.baseline(topicKey, []);
  }
  markTopic(topicKey, stamp) {
    this.run(`INSERT INTO topic_marks(topic_key,stamp,initialized_ms) VALUES (?,?,?)
      ON CONFLICT(topic_key) DO UPDATE SET stamp=excluded.stamp WHERE stamp<>excluded.stamp`, topicKey, stamp, Date.now());
  }

  fact(scope, kind, id, data = {}) {
    const row = this.one(`INSERT INTO events(scope_key,kind,event_key,at_ms,data_json) VALUES(?,?,?,?,?)
      ON CONFLICT(scope_key,event_key) DO NOTHING RETURNING seq`, scope, kind, id, Date.now(), json(data));
    return row?.seq;
  }

  queue(seq, action, target, payload, entryKey = null, taskId = null, due = Date.now()) {
    if (!seq) return;
    const id = crypto.randomUUID();
    const inserted = this.run(`INSERT INTO outbox(effect_id,entry_key,task_id,event_seq,action,target,state,due_ms,data_json)
      VALUES (?,?,?,?,?,?,'ready',?,?) ON CONFLICT(event_seq,action,target) DO NOTHING`,
    id, entryKey, taskId, seq, action, target, due, json(payload));
    if (inserted) return id;
  }

  effect(id) { return this.one('SELECT * FROM outbox WHERE effect_id=?', id); }
  cancelEffects(row) {
    this.run(`UPDATE outbox SET state='cancelled',due_ms=NULL,lease_token=NULL
      WHERE entry_key=? AND action<>'log' AND state NOT IN ('acked','cancelled')`, row.entry_key);
  }
  claim(id, now, ttl) {
    if (!this.live) return null;
    return this.one(`UPDATE outbox SET state='leased',lease_token=?,due_ms=?
      WHERE effect_id=? AND state IN ('ready','leased') AND due_ms<=? RETURNING *`,
    crypto.randomUUID(), now + ttl, id, now);
  }
  sending(job, now, ttl) {
    if (!this.live) return null;
    return this.one(`UPDATE outbox SET state='sending',attempt_id=attempt_id+1,due_ms=?
      WHERE effect_id=? AND lease_token=? AND state='leased' AND due_ms>? RETURNING *`,
    now + ttl, job.effect_id, job.lease_token, now);
  }
  release(job, state, due, payload = unpack(job)) {
    return this.run(`UPDATE outbox SET state=?,due_ms=?,lease_token=NULL,data_json=?
      WHERE effect_id=? AND lease_token=? AND state=? AND attempt_id=?`, state, due, json(payload),
    job.effect_id, job.lease_token, job.state, job.attempt_id);
  }
  ack(job, verified = false, now = Date.now()) {
    return this.run(acknowledge, { effect: job.effect_id, attempt: job.attempt_id ?? null,
      lease: job.lease_token ?? null, verified: Number(verified), now });
  }

  loadTaskState() {
    return {
      tasks: this.all('SELECT data_json FROM tasks ORDER BY queue_order').map(unpack),
      delegations: this.all('SELECT external_id,task_id FROM entries WHERE bound=1 ORDER BY rowid').map(r => [r.external_id, r.task_id]),
      sequence: this.get('sequence', 0),
      voidedTaskIds: [...new Set([...this.get('voided', []), ...this.all("SELECT task_id FROM tasks WHERE status IN ('CLOSED','FUSED')").map(r => r.task_id)])]
    };
  }
  entryView(row) {
    const item = unpack(row);
    for (const job of this.all("SELECT * FROM outbox WHERE entry_key=? AND action IN ('wake','takeover')", row.entry_key)) {
      const { event } = unpack(job);
      (item.dispatchRecords ||= {})[event?.eventId || job.effect_id] = {
        event, confirmed: job.state === 'acked', lease: job.lease_token ? { token: job.lease_token, expiresAt: job.due_ms } : null
      };
    }
    return item;
  }
  snapshot() {
    const projects = Object.fromEntries(this.all('SELECT * FROM projects').map(r => [r.project_id, unpack(r)]));
    const tombstones = Object.fromEntries(this.all('SELECT * FROM tombstones ORDER BY generation').map(r => [r.external_id,
      { status: r.status, eventId: r.event_id, archivedAt: new Date(r.archived_ms).toISOString() }]));
    const entries = this.all('SELECT * FROM entries WHERE is_head=1 ORDER BY rowid').map(row => this.entryView(row));
    return { version: 4, enabled: this.enabled, shadowMode: this.shadowMode, entries, projects, tombstones, taskState: this.loadTaskState() };
  }

  async archiveTerminalEntries({ maxTerminalEntries = 100, archivePath } = {}) {
    archivePath ||= path.join(path.dirname(this.filePath), 'ledger.archive.json');
    const marker = key('archive', archivePath);
    const token = crypto.randomUUID();
    const rows = await this.write(() => {
      const previous = this.get(marker);
      if (previous) {
        let busy = true;
        try { process.kill(previous.pid, 0); }
        catch (err) { if (err.code === 'ESRCH') busy = false; }
        if (busy) throw Object.assign(new Error('Archive already in progress'), { code: 'SQLITE_BUSY' });
      }
      const rows = this.all(`SELECT * FROM entries WHERE is_head=1 AND bound=0
        AND status IN ('delivered','completed','cancelled','exhausted','deferred_expired')
        AND NOT EXISTS(SELECT 1 FROM outbox WHERE outbox.entry_key=entries.entry_key AND state NOT IN ('acked','cancelled'))
        ORDER BY updated_ms DESC,rowid DESC LIMIT -1 OFFSET ?`, Math.max(0, Math.floor(Number(maxTerminalEntries) || 0)));
      if (rows.length) this.set(marker, { pid: process.pid, token });
      return rows;
    });
    if (!rows.length) return { archivedCount: 0, archivePath };
    try {
      return await this.archiveBatch(rows, archivePath, marker, token);
    } catch (error) {
      await this.write(() => {
        if (this.get(marker)?.token === token) this.run('DELETE FROM settings WHERE key=?', marker);
      });
      throw error;
    }
  }
  async archiveBatch(rows, archivePath, marker, token) {
    const existing = await this.fs.readFile(archivePath, 'utf8').then(JSON.parse, e => {
      if (e.code === 'ENOENT') return [];
      throw e;
    });
    if (!Array.isArray(existing)) throw new TypeError('Invalid archive schema');
    const records = new Map(existing.map(i => [i.id, i]));
    for (const row of rows.reverse()) records.set(row.external_id, this.entryView(row));
    const tmp = archivePath + '.' + crypto.randomUUID() + '.tmp';
    try {
      await this.fs.writeFile(tmp, json([...records.values()]) + '\n', { mode: 0o600, flag: 'wx', flush: true });
      await this.fs.rename(tmp, archivePath);
    } finally { await this.fs.rm(tmp, { force: true }); }
    const archivedCount = await this.write(() => {
      if (this.get(marker)?.token !== token) throw new Error('Archive ownership changed');
      this.run('DELETE FROM settings WHERE key=?', marker);
      let n = 0;
      for (const row of rows) {
        if (!this.run('UPDATE entries SET is_head=0 WHERE entry_key=? AND rev=? AND is_head=1 AND bound=0', row.entry_key, row.rev)) continue;
        this.run('INSERT OR REPLACE INTO tombstones VALUES(?,?,?,?,?)', row.external_id, row.generation, row.status,
          unpack(row).eventId || null, Date.now());
        n++;
      }
      return n;
    });
    return { archivedCount, archivePath };
  }

  async verifyAndSummarizeResult(resultFilePath, { maxSummaryChars = 400, content, fileStat } = {}) {
    const target = String(resultFilePath || '').trim();
    if (!target) return { ok: false, error: 'resultFilePath is required' };
    try {
      const stat = fileStat || await this.fs.stat(target);
      if (!stat?.isFile?.()) return { ok: false, error: 'result path is not a file' };
      const raw = content ?? await this.fs.readFile(target, 'utf8');
      const sha256 = crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
      let summarySource = raw;
      try {
        const parsed = JSON.parse(raw);
        const candidates = [parsed?.message, parsed?.summary, parsed?.result, parsed?.output, parsed?.error, raw];
        summarySource = candidates.find(value => typeof value === 'string' && value.trim()) ?? raw;
        if (typeof summarySource !== 'string') summarySource = JSON.stringify(summarySource);
      } catch { /* non-JSON text fallback */ }
      const summary = extractTailSummary(summarySource, maxSummaryChars);
      return {
        ok: true,
        summary,
        resultRef: {
          path: target,
          size: stat.size,
          sha256,
          mtimeMs: stat.mtimeMs,
          verifiedAt: new Date().toISOString(),
        },
      };
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  }
}

module.exports = {
  EventLedger, createLedger: options => new EventLedger(options), STATUSES, ARCHIVABLE_STATUSES,
  DEFAULT_PATH, extractTailSummary, unpack, key, terminal,
};
