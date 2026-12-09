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
const emptyLedger = () => ({ version: 1, enabled: true, shadowMode: false, entries: [], tombstones: {}, topicCursors: {}, humanCursors: {}, taskState: { tasks: [], delegations: [], sequence: 0 } });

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

class EventLedger {
  constructor(options = {}) {
    this.filePath = options.filePath || options.path || process.env.EVENT_FLOWLOCK_LEDGER_PATH || DEFAULT_PATH;
    this.fs = { ...fs, ...options.fsOps };
    this.bakPath = `${this.filePath}.bak`;
    this.lockPath = `${this.filePath}.lock`;
    this.lockTimeoutMs = options.lockTimeoutMs ?? 10000;
    this.lockStaleMs = options.lockStaleMs ?? 30000;
    this.data = null;
    this.lastRecovery = null;
    this.writeQueue = Promise.resolve();
  }

  async load() {
    return this._enqueue(() => this._withFileLock(async () => {
      this.lastRecovery = null;
      await this._readLatest();
      return this.snapshot();
    }));
  }

  async _readLatest() {
    const io = this.fs;
    let raw;
    let restoredFromBak = false;
    try {
      try { raw = await io.readFile(this.filePath, 'utf8'); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        try {
          await io.rename(this.bakPath, this.filePath);
          restoredFromBak = true;
        }
        catch (restore) { if (restore.code !== 'ENOENT') throw restore; }
        raw = await io.readFile(this.filePath, 'utf8');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // Contract: fresh bootstrap (neither ledger nor .bak exists) is normal initialization,
      // not a recovery event; lastRecovery remains null (only bak_restored / corrupt_rebuilt / boot_interrupted notify).
      this.data = emptyLedger();
      await this._save();
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) throw new Error('Invalid ledger schema');
      this.data = {
        version: Number(parsed.version) || 1,
        enabled: parsed.enabled !== false,
        shadowMode: parsed.shadowMode === true,
        entries: parsed.entries,
        tombstones: parsed.tombstones && typeof parsed.tombstones === 'object' && !Array.isArray(parsed.tombstones) ? parsed.tombstones : {},
        topicCursors: parsed.topicCursors && typeof parsed.topicCursors === 'object' && !Array.isArray(parsed.topicCursors) ? parsed.topicCursors : {},
        humanCursors: parsed.humanCursors && typeof parsed.humanCursors === 'object' && !Array.isArray(parsed.humanCursors) ? parsed.humanCursors : {},
        taskState: parsed.taskState && typeof parsed.taskState === 'object' && Array.isArray(parsed.taskState.tasks) ? parsed.taskState : { tasks: [], delegations: [], sequence: 0 },
      };
      if (restoredFromBak) {
        this.lastRecovery = {
          type: 'bak_restored',
          recoveredAt: new Date().toISOString(),
          interruptedCount: 0,
          broadcasted: false,
        };
      }
    } catch {
      const corruptName = `ledger.corrupt.${Date.now()}.json`;
      await io.writeFile(path.join(path.dirname(this.filePath), corruptName), raw, 'utf8');
      this.data = emptyLedger();
      await this._save();
      this.lastRecovery = {
        type: 'corrupt_rebuilt',
        corruptFile: corruptName,
        recoveredAt: new Date().toISOString(),
        interruptedCount: 0,
        broadcasted: false,
      };
    }
  }

  _enqueue(fn) {
    const run = this.writeQueue.then(fn);
    this.writeQueue = run.catch(() => {});
    return run;
  }

  async _withFileLock(fn) {
    const io = this.fs;
    await io.mkdir(path.dirname(this.filePath), { recursive: true });
    const token = crypto.randomUUID();
    const started = Date.now();
    let handle;
    for (let attempt = 0; !handle; attempt++) {
      try { handle = await io.open(this.lockPath, 'wx'); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        try {
          const stat = await io.stat(this.lockPath);
          const owner = JSON.parse(await io.readFile(this.lockPath, 'utf8'));
          let alive = true;
          try { process.kill(owner.pid, 0); } catch (e) { alive = e.code !== 'ESRCH'; }
          if (!alive && Date.now() - stat.mtimeMs > this.lockStaleMs) {
            throw new Error('Stale ledger lock: stop all writers before recovery');
          }
        } catch (e) {
          // A crash before writing lock metadata leaves an empty lock; never reclaim by pathname.
          if (e instanceof SyntaxError) {
            const stat = await io.stat(this.lockPath).catch(() => null);
            if (stat && Date.now() - stat.mtimeMs > this.lockStaleMs) {
              throw new Error('Invalid stale ledger lock: stop all writers before recovery');
            }
          } else if (e.code !== 'ENOENT') throw e;
        }
        if (Date.now() - started >= this.lockTimeoutMs) throw new Error('Ledger lock timeout');
        await new Promise(resolve => setTimeout(resolve, Math.min(50, 5 + attempt * 5)));
      }
    }
    try {
      await handle.writeFile(JSON.stringify({ token, pid: process.pid }));
      await handle.sync();
      return await fn();
    } finally {
      await handle.close();
      const owner = await io.readFile(this.lockPath, 'utf8').catch(() => '');
      if (!owner || owner === JSON.stringify({ token, pid: process.pid })) await io.unlink(this.lockPath).catch(() => {});
    }
  }

  snapshot() { return structuredClone(this.data || emptyLedger()); }

  async _save(state = this.data) {
    const io = this.fs;
    const data = JSON.stringify(state || emptyLedger(), null, 2) + '\n';
    const dir = path.dirname(this.filePath);
    await io.mkdir(dir, { recursive: true });
    const temp = path.join(dir, `.${path.basename(this.filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`);
    try {
      const handle = await io.open(temp, 'wx');
      try { await handle.writeFile(data, 'utf8'); await handle.sync(); }
      finally { await handle.close(); }
      try { await io.rename(temp, this.filePath); }
      catch (error) {
        if (!['EEXIST', 'EPERM', 'EBUSY'].includes(error.code)) throw error;
        await io.rename(this.filePath, this.bakPath);
        try { await io.rename(temp, this.filePath); }
        catch (replacementError) {
          try { await io.rename(this.bakPath, this.filePath); }
          catch (restoreError) { replacementError.restoreError = restoreError; }
          throw replacementError;
        }
      }
      await io.rm(this.bakPath, { force: true });
    } finally {
      await io.rm(temp, { force: true }).catch(() => {});
    }
  }

  async _mutate(fn) {
    return this._enqueue(async () => {
      let committed;
      const result = await this._withFileLock(async () => {
        await this._readLatest();
        const before = this.snapshot();
        try {
          const value = await fn();
          committed = this.snapshot();
          this.data = before;
          if (JSON.stringify(committed) !== JSON.stringify(before)) await this._save(committed);
          return value;
        } catch (error) { this.data = before; throw error; }
      });
      this.data = committed;
      return result;
    });
  }

  async loadTaskState() { if (!this.data) await this.load(); return structuredClone(this.data.taskState || { tasks: [], delegations: [], sequence: 0 }); }

  async saveTaskState(state) { return this._mutate(() => { this.data.taskState = structuredClone(state); return true; }); }

  async claimLease(id, { key = id, leaseId, owner, nowMs, leaseTtlMs = 30000, patch = {} } = {}) {
    return this._mutate(() => {
      const clock = nowMs ?? Date.now();
      const item = this.data.entries.find(entry => entry.id === id);
      const record = item?.dispatchRecords?.[key];
      const reject = reason => ({ acquired: false, reason, entry: record ? structuredClone(record) : null });
      if (!item) return reject('missing');
      if (!this.data.enabled) return reject('disabled');
      if (record?.confirmed) return reject('confirmed');
      if (record?.lease && record.lease.expiresAt > clock) return reject('leased');
      const claimed = { ...record, ...patch, confirmed: false, lease: { owner, token: leaseId || crypto.randomUUID(), expiresAt: clock + leaseTtlMs } };
      item.dispatchRecords = { ...item.dispatchRecords, [key]: claimed };
      return { acquired: true, entry: structuredClone(claimed) };
    });
  }

  async updateDispatch(id, key, record, { token, insertOnly = false } = {}) {
    return this._mutate(() => {
      const item = this.data.entries.find(entry => entry.id === id);
      if (!item) throw new Error(`Unknown delegation: ${id}`);
      const current = item.dispatchRecords?.[key];
      if (insertOnly && current) return false;
      if (!insertOnly && (!token || current?.lease?.token !== token || current.confirmed)) return false;
      item.dispatchRecords = { ...item.dispatchRecords, [key]: structuredClone(record) };
      return true;
    });
  }

  async upsert(entry) {
    if (!entry || !entry.id) throw new TypeError('entry.id is required');
    return this._mutate(() => {
      const now = new Date().toISOString();
      const old = this.data.entries.find(item => item.id === entry.id);
      const identity = normalizeIdentityFields(entry, old);
      const merged = {
        source: '',
        topicId: null,
        agentName: null,
        coordinatorAgent: null,
        workerAgent: null,
        senderName: null,
        status: 'pending',
        retryCount: 0,
        maxRetries: 2,
        createdAt: now,
        payload: null,
        resultRef: null,
        lastError: null,
        ...old,
        ...entry,
        ...identity,
        updatedAt: now,
      };
      if (!STATUSES.has(merged.status)) throw new TypeError(`Invalid status: ${merged.status}`);
      if (old) this.data.entries[this.data.entries.indexOf(old)] = merged;
      else this.data.entries.push(merged);
      return structuredClone(merged);
    });
  }

  async getPending() {
    if (!this.data) await this.load();
    return structuredClone(this.data.entries.filter(entry => entry.status === 'pending'));
  }

  async markStatus(id, status, details = {}, { expectedStatuses = null } = {}) {
    if (!STATUSES.has(status)) throw new TypeError(`Invalid status: ${status}`);
    return this._mutate(() => {
      const item = this.data.entries.find(entry => entry.id === id);
      if (!item) return null;
      if (expectedStatuses && !expectedStatuses.includes(item.status)) return null;
      Object.assign(item, details, { status, updatedAt: new Date().toISOString() });
      return structuredClone(item);
    });
  }

  async claimTakeover(id, { maxAttempts = 2 } = {}) {
    const limit = Math.max(1, Number(maxAttempts) || 2);
    return this._mutate(() => {
      const item = this.data.entries.find(entry => entry.id === id);
      if (!item) return { acquired: false, reason: 'missing', entry: null };
      if (['delivered', 'cancelled', 'exhausted', 'deferred_expired'].includes(item.status)) {
        return { acquired: false, reason: 'terminal', entry: structuredClone(item) };
      }
      if (item.takeoverInFlight === true) {
        return { acquired: false, reason: 'in_flight', entry: structuredClone(item) };
      }
      const prevAttempts = Number(item.takeoverAttempts) || 0;
      if (prevAttempts >= limit) {
        return { acquired: false, reason: 'exhausted', attempts: prevAttempts, maxAttempts: limit, entry: structuredClone(item) };
      }
      item.takeoverInFlight = true;
      item.takeoverAttempts = prevAttempts + 1;
      item.updatedAt = new Date().toISOString();
      return {
        acquired: true,
        reason: 'claimed',
        attempt: item.takeoverAttempts,
        maxAttempts: limit,
        entry: structuredClone(item),
      };
    });
  }

  async releaseTakeover(id, { error = null } = {}) {
    return this._mutate(() => {
      const item = this.data.entries.find(entry => entry.id === id);
      if (!item) return null;
      item.takeoverInFlight = false;
      if (error != null) item.lastTakeoverError = String(error);
      item.updatedAt = new Date().toISOString();
      return structuredClone(item);
    });
  }

  async incrementRetry(id) {
    return this._mutate(() => {
      const item = this.data.entries.find(entry => entry.id === id);
      if (!item) return null;
      item.retryCount = (Number(item.retryCount) || 0) + 1;
      if (item.retryCount >= (Number(item.maxRetries) || 2)) item.status = 'exhausted';
      item.updatedAt = new Date().toISOString();
      return structuredClone(item);
    });
  }

  async markPendingAsInterruptedOnBoot(options = {}) {
    const source = typeof options === 'string' ? options : options?.source;
    const count = await this._mutate(() => {
      let n = 0;
      const now = new Date().toISOString();
      for (const item of this.data.entries) {
        if (item.status === 'pending' && (!source || !item.source || item.source === source)) {
          item.status = 'interrupted';
          item.updatedAt = now;
          n++;
        }
      }
      return n;
    });
    if (count > 0) {
      const now = new Date().toISOString();
      const prevType = this.lastRecovery?.type;
      this.lastRecovery = {
        ...(this.lastRecovery || {}),
        type: prevType && !prevType.includes('interrupted') ? `${prevType}+interrupted` : (prevType || 'boot_interrupted'),
        interruptedCount: (this.lastRecovery?.interruptedCount || 0) + count,
        recoveredAt: now,
        broadcasted: false,
      };
    }
    return count;
  }

  async setEnabled(enabled) {
    return this._mutate(() => { this.data.enabled = Boolean(enabled); return this.data.enabled; });
  }

  async setShadowMode(enabled) {
    return this._mutate(() => { this.data.shadowMode = Boolean(enabled); return this.data.shadowMode; });
  }

  hasTombstone(id, eventId = null) {
    const key = String(id || '');
    const record = this.data?.tombstones?.[key];
    if (!record) return false;
    if (!eventId || !record.eventId) return true;
    return record.eventId === String(eventId);
  }

  getTopicCursor(topicId) {
    const cursor = this.data?.topicCursors?.[String(topicId || '')];
    return cursor ? structuredClone(cursor) : null;
  }

  async setTopicCursor(topicId, cursor = {}) {
    const key = String(topicId || '').trim();
    if (!key) throw new TypeError('topicId is required');
    return this._mutate(() => {
      const prev = this.data.topicCursors[key] || {};
      const seenList = Array.isArray(cursor.seenIds) ? cursor.seenIds.slice(-200) : (prev.seenIds || []);
      const next = {
        ...prev,
        ...cursor,
        seenIds: seenList,
        updatedAt: new Date().toISOString(),
      };
      this.data.topicCursors[key] = next;
      return structuredClone(next);
    });
  }

  getHumanCursor(topicId) {
    const cursor = this.data?.humanCursors?.[String(topicId || '')];
    return cursor ? structuredClone(cursor) : null;
  }

  async setHumanCursor(topicId, cursor = {}) {
    const key = String(topicId || '').trim();
    if (!key) throw new TypeError('topicId is required');
    return this._mutate(() => {
      this.data.humanCursors ||= Object.create(null);
      const next = { ...cursor, updatedAt: new Date().toISOString() };
      this.data.humanCursors[key] = next;
      return structuredClone(next);
    });
  }

  async markDelivered(id, { deliveredBy = null, note = null, force = false } = {}) {
    return this._mutate(() => {
      const item = this.data.entries.find(entry => entry.id === id);
      if (!item) return null;
      if (item.status === 'delivered') return structuredClone(item);
      if (!force && !['worker_completed', 'review_pending', 'completed'].includes(item.status)) {
        throw new Error(`Cannot mark entry ${id} delivered from status ${item.status}`);
      }
      const now = new Date().toISOString();
      item.status = 'delivered';
      item.deliveredAt = now;
      item.deliveredBy = deliveredBy || item.coordinatorAgent || item.agentName || null;
      if (note != null) item.deliveryNote = String(note);
      item.updatedAt = now;
      return structuredClone(item);
    });
  }

  async verifyAndSummarizeResult(resultFilePath, { maxSummaryChars = 400 } = {}) {
    const target = String(resultFilePath || '').trim();
    if (!target) return { ok: false, error: 'resultFilePath is required' };
    try {
      const stat = await this.fs.stat(target);
      if (!stat?.isFile?.()) return { ok: false, error: 'result path is not a file' };
      const raw = await this.fs.readFile(target, 'utf8');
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

  async archiveTerminalEntries({ maxTerminalEntries = 100, archivePath = null } = {}) {
    const limit = Math.max(0, Number(maxTerminalEntries) || 0);
    const targetArchive = archivePath || path.join(path.dirname(this.filePath), 'ledger.archive.json');
    const archivedCount = await this._mutate(async () => {
      const terminals = this.data.entries
        .filter(item => ARCHIVABLE_STATUSES.has(item.status))
        .sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')));
      if (terminals.length <= limit) return 0;
      const overflow = terminals.slice(0, terminals.length - limit);
      const overflowIds = new Set(overflow.map(item => item.id));

      let existing = [];
      try {
        const raw = await this.fs.readFile(targetArchive, 'utf8');
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) throw new TypeError('Invalid archive schema');
        existing = parsed;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }

      const byId = new Map();
      for (const item of existing) {
        if (item && item.id) byId.set(item.id, item);
      }
      for (const item of overflow) {
        byId.set(item.id, structuredClone(item));
      }
      const mergedArchive = [...byId.values()];
      await this.fs.writeFile(targetArchive, JSON.stringify(mergedArchive, null, 2) + '\n', 'utf8');

      const now = new Date().toISOString();
      for (const item of overflow) {
        this.data.tombstones[item.id] = {
          status: item.status,
          eventId: item.eventId || null,
          archivedAt: now,
        };
      }
      this.data.entries = this.data.entries.filter(item => !overflowIds.has(item.id));
      return overflow.length;
    });
    return { archivedCount, archivePath: targetArchive };
  }
}

module.exports = {
  EventLedger,
  createLedger: options => new EventLedger(options),
  STATUSES,
  ARCHIVABLE_STATUSES,
  DEFAULT_PATH,
  extractTailSummary,
};
