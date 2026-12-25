'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const TERMINAL = new Set(['completed', 'failed', 'timeout', 'cancelled']);
const DEFAULT_DIR = path.resolve(__dirname, '..', '..', '..', '..', '..', 'VCPToolBox', 'VCPAsyncResults');
const DEFAULT_USERDATA_DIR = path.resolve(__dirname, '..', '..', '..', '..', 'AppData', 'UserData');
const ASYNC_PLACEHOLDER_RE = /\{\{VCP_ASYNC_RESULT::AgentAssistant::(aa-delegation-[a-z0-9-]+)\}\}/gi;
const REAL_DELEGATION_ID_RE = /^aa-delegation-\d{10,}-[a-f0-9]{6,}$/i;

function normalizeStatus(value) {
  const status = String(value || '').trim().toLowerCase();
  return ({ succeed: 'completed', succeeded: 'completed', success: 'completed', error: 'failed', canceled: 'cancelled' })[status] || status;
}

function stripNonLiveText(text) {
  return String(text || '')
    .replace(/<<<\[TOOL_REQUEST\]>>>[\s\S]*?<<<\[END_TOOL_REQUEST\]>>>/g, '')
    .replace(/<!--\s*VCP_TOOL_PAYLOAD\s*-->[\s\S]*?<!--\s*VCP_TOOL_PAYLOAD_END\s*-->/g, '')
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n|$)[\s\S]*?(?:^ {0,3}\1[ \t]*(?=\r?$)|(?![\s\S]))/gm, '')
    .replace(/(`+)[^\n]*?\1/g, '')
    .replace(/^\s*>.*$/gm, '');
}

const { DirectoryWatch, readJson, stat, stamp } = require('../watch');
const { key, unpack } = require('../ledger');
const { Coalescer, DeadlineClock } = require('../clock');
const { setImmediate: yieldLoop, setTimeout: delay } = require('node:timers/promises');

const resultName = /^AgentAssistant-(.+)\.json$/i;
function resultMatches(id, value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && String(value.delegationId || value.requestId || value.id || id) === id;
}
const names = async dir => {
  try { return (await fsp.readdir(dir, { withFileTypes: true })).filter(x => x.isDirectory()).map(x => x.name); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
};
function topicFor(owner, topic) {
  const group = owner.startsWith('_Group_') || /^(?:_Group_|group_topic_)/i.test(topic);
  const type = owner.startsWith('_Group_') ? 'group' : 'agent';
  return { owner, topic, group, type, scope: key(type, owner, topic) };
}

class AgentAssistantAdapter {
  constructor({
    ledger, clock, remote, onHistory, onShadow, verifySpeaker,
    asyncResultsDir,
    userDataDir,
    autoDiscover,
    verifyDelegation = null,
    strictTruthSource = false,
    twoStageDelivery = false,
    discoverWindowMs = 1800000,
    pollIntervalMs,
    timeoutMs = 900000,
    debounceMs = 80,
  } = {}) {
    if (!ledger) throw new TypeError('ledger is required');
    this.ledger = ledger;
    this.remote = remote;
    this.asyncResultsDir = asyncResultsDir || process.env.AGENT_ASSISTANT_ASYNC_RESULTS_DIR || DEFAULT_DIR;
    this.userDataDir = userDataDir || process.env.EVENT_FLOWLOCK_USERDATA_DIR || DEFAULT_USERDATA_DIR;
    this.autoDiscover = autoDiscover !== undefined ? Boolean(autoDiscover) : (!asyncResultsDir || Boolean(userDataDir));
    this.verifyDelegation = typeof verifyDelegation === 'function' ? verifyDelegation : null;
    this.strictTruthSource = Boolean(strictTruthSource);
    this.twoStageDelivery = Boolean(twoStageDelivery);
    this.discoverWindowMs = Number(discoverWindowMs) || 1800000;
    this.pollIntervalMs = Number(pollIntervalMs || process.env.EVENT_FLOWLOCK_POLL_INTERVAL_MS) || 3000;
    this.timeoutMs = Number(timeoutMs) || 900000;
    this.debounceMs = debounceMs;
    this.handlers = new Set();
    this.startedAt = Date.now();
    this.shadowLog = [];
    this.cache = new Map();
    this.dirty = new Map();
    this.changedPaths = new Map();
    this.files = new Coalescer();
    this.clock = clock || new DeadlineClock(ledger);
    this.ownClock = !clock;
    this.onHistory = onHistory;
    this.onShadow = onShadow;
    this.verifySpeaker = verifySpeaker;
    this.hot = new Map();
    this.watches = [];
    this.shadow = new Map();
    this.retries = new Map();
  }
  getShadowLog() {
    return this.shadowLog.slice();
  }

  _recordShadow(record) {
    this.shadowLog.push({ ...record, at: new Date().toISOString() });
    if (this.shadowLog.length > 200) this.shadowLog.shift();
  }

  onEvent(handler) {
    if (typeof handler !== 'function') throw new TypeError('handler must be a function');
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
  async start({ interrupted = [] } = {}) {
    if (this.started) return;
    this.started = true;
    if (this.ownClock) this.clock.start(() => this._scanPending());
    await fsp.mkdir(this.asyncResultsDir, { recursive: true });
    const recover = () => this.recover();
    this.watches.push(new DirectoryWatch(this.clock, this.asyncResultsDir, name => {
      if (resultName.test(name)) this.later(path.join(this.asyncResultsDir, name));
    }, recover));
    if (this.autoDiscover) {
      await fsp.mkdir(this.userDataDir, { recursive: true });
      this.watches.push(new DirectoryWatch(this.clock, this.userDataDir, (name, event) => {
        const parts = name.split(/[\\/]/);
        if (parts.length === 4 && parts[1] === 'topics' && parts[3] === 'history.json') {
          const scope = topicFor(parts[0], parts[2]);
          this.later(path.join(this.userDataDir, name), scope);
        // A directory metadata change can be generated by our own enumeration on Windows.
        } else if (event === 'rename' && parts.length <= 3 && (parts.length === 1 || parts[1] === 'topics')) {
          this.clock.at('tree:' + parts[0], Date.now() + this.debounceMs, () => this.inventory(parts[0]));
        }
      }, recover, true));
    }
    for (const watch of this.watches) watch.open();
    if (this.ledger.enabled) {
      for (const item of interrupted) {
        const row = this.ledger.entry(item.id);
        if (!row || row.status !== 'pending' || this.remote?.owns(row.entry_key)) continue;
        const settled = await this.check(item.id);
        if (!settled && this.ledger.live && !this.retries.has(this._resultPath(item.id))) {
          await this.emit(row, 'interrupted', { lastError: 'boot_interrupted' });
        }
      }
      // A new macOS watch can miss writes just after open(). Let the stream
      // settle before the one startup inventory, never poll after it.
      if (process.platform === 'darwin' && this.autoDiscover) await delay(25);
      await this.recover();
    }
  }

  async stop() {
    this.started = false;
    for (const watcher of this.watches) watcher.close();
    this.watches.length = 0;
    if (this.ownClock) this.clock.stop();
    this.hot.clear();
    this.clock.cancel(this.changedPaths);
    this.changedPaths.clear();
    await this.files.drain();
    if (this.dirty.size && this.ledger.live) await this.ledger.write(() => {
      for (const [topic, version] of this.dirty) this.ledger.markTopic(topic, version);
    });
    this.dirty.clear();
  }

  later(file, scope, retry = false) {
    if (!this.started || !this.ledger.enabled) return;
    const attempt = retry ? (this.retries.get(file) || 0) + 1 : 0;
    if (attempt > 5) return;
    if (retry) this.retries.set(file, attempt);
    else this.retries.delete(file);
    if (scope && !retry) {
      // A mobile sync can touch hundreds of histories together. Keep one deadline
      // for this burst so a busy path cannot postpone the others indefinitely.
      const queue = this.changedPaths;
      this.clock.cancel(file);
      queue.set(file, scope);
      if (!this.clock.tickets.has(queue)) this.clock.at(queue, Date.now() + this.debounceMs,
        () => this.files.run(queue, true, () => this.flushPaths()));
      return;
    }
    this.clock.at(file, Date.now() + (retry ? 100 * 2 ** attempt : this.debounceMs),
      () => scope ? this.scan(scope, true) : this._readResult(file));
  }
  async flushPaths() {
    const paths = [...this.changedPaths.values()];
    this.changedPaths.clear();
    for (let i = 0; i < paths.length; i += 64) {
      if (!this.started || !this.ledger.enabled) return;
      const batch = [];
      const reads = await Promise.allSettled(paths.slice(i, i + 64).map(info => this.scan(info, true, batch)));
      for (const result of reads) if (result.status === 'rejected') this.clock.onError(result.reason);
      if (batch.length) await this.commit(batch);
    }
  }
  _resultPath(id) {
    if (/[\\/\0]/.test(id)) throw new TypeError('Invalid delegationId');
    return path.join(this.asyncResultsDir, 'AgentAssistant-' + id + '.json');
  }
  file({ owner, topic }) { return path.join(this.userDataDir, owner, 'topics', topic, 'history.json'); }
  async recover() {
    if (!this.ledger.enabled) return;
    this.shadow.clear();
    await this._scanPending();
    if (this.autoDiscover) {
      await this.inventory();
      const checked = new Set();
      for (const row of this.ledger.all("SELECT delegation_id,data_json FROM evidence WHERE kind='candidate'")) {
        const id = row.delegation_id;
        if (checked.has(id)) continue;
        const evidence = unpack(row);
        if (evidence.historical) {
          const current = await stat(this._resultPath(id));
          if (!current || stamp(current) === evidence.resultStamp) continue;
        }
        checked.add(id);
        await this.check(id);
      }
    }
  }
  inventory(owner) {
    return this.files.run('inventory:' + (owner || ''), false, async() => {
      if (!this.ledger.enabled) return;
      const batch = [];
      const baseline = !this.ledger.get('historyReady', false);
      for (const name of owner ? [owner] : await names(this.userDataDir)) {
        for (const topic of await names(path.join(this.userDataDir, name, 'topics'))) {
          if (!this.started) return;
          const info = topicFor(name, topic);
          await this.scan(info, false, batch, baseline);
          if (batch.length && batch.length % 32 === 0) await yieldLoop();
          if (batch.length >= 2048) await this.commit(batch.splice(0));
        }
      }
      if (batch.length || baseline) await this.commit(batch, !owner);
    });
  }
  async scan(info, force, batch, baseline = false, validated = null) {
    const file = this.file(info);
    return this.files.run(file, force, async forced => {
      const db = this.ledger;
      if (!db.enabled) return;
      const before = await stat(file);
      const { scope, topic, owner, group, type } = info;
      const previous = this.cache.get(scope) || db.one('SELECT stamp FROM topic_marks WHERE topic_key=?', scope)?.stamp;
      if (!forced && before && previous === stamp(before)) return;
      const record = await readJson(file, before);
      if (record?.partial || (record && !Array.isArray(record.value))) return this.later(file, info, true);
      this.retries.delete(file);
      if (!record && !previous) return;
      const candidates = new Map();
      const speakers = new Map();
      const history = record?.value || [];
      for (const msg of history) {
        if (msg?.role !== 'assistant' || typeof msg.content !== 'string' || !/VCP_ASYNC_RESULT/i.test(msg.content)) continue;
        if (typeof msg._metadata?.resultReceipt === 'string' && typeof msg.id === 'string' && db.one(
          "SELECT 1 FROM outbox WHERE effect_id=? AND action='deliver_direct' AND entry_key IN (SELECT entry_key FROM jobs WHERE message_id=?)",
          msg._metadata.resultReceipt, msg.id ?? null)) continue;
        const agent = String(msg.name || msg.maid || msg.agentId || (group ? '' : owner)).trim();
        if (!agent) continue;
        for (const [, id] of stripNonLiveText(msg.content).matchAll(ASYNC_PLACEHOLDER_RE)) {
          if (group && this.verifySpeaker) {
            if (!speakers.has(agent)) speakers.set(agent, await this.verifySpeaker(topic, agent));
            if (!speakers.get(agent)) continue;
          }
          if (db.entry(id) || db.hasTombstone(id) || candidates.has(id)) continue;
          const result = await stat(this._resultPath(id));
          const historical = result && result.mtimeMs < db.get('firstBaselineMs', this.startedAt);
          const initial = (baseline && !previous) || unpack(db.one("SELECT data_json FROM evidence WHERE delegation_id=? AND evidence_key=?", id, scope))?.initial;
          let verified = false, proof;
          if (!historical) {
            if (result?.isFile()) {
              const file = this._resultPath(id);
              const document = await this.resultDocument(file, result);
              if (document?.partial) this.later(file, null, true);
              if (resultMatches(id, document?.value)) { verified = true; proof = document; }
            } else if (this.verifyDelegation) {
              try { verified = validated?.has(id) || !!(await this.verifyDelegation(id)); }
              catch { /* Preserve this candidate for retry without suppressing its neighbours. */ }
            } else verified = !initial && !this.strictTruthSource && REAL_DELEGATION_ID_RE.test(id);
          }
          const item = { id, source: 'AgentAssistant', ownerType: type, ownerId: owner, topicId: topic, agentName: agent,
            coordinatorAgent: agent, timeoutMs: this.timeoutMs, requireDeliveryConfirm: this.twoStageDelivery || group };
          candidates.set(id, { initial, item, verified, historical: !!historical, resultStamp: historical ? stamp(result) : undefined, proof, msg: msg.id || msg.messageId || null });
        }
      }
      const change = { info, stamp: record?.stamp || 'deleted', candidates, previous };
      if (batch && (force || !forced)) batch.push(change);
      else await this.commit([change]);
      if (this.onHistory && record) await this.onHistory(info, record, file);
    });
  }

  async commit(batch, ready = false) {
    const db = this.ledger;
    if (!db.enabled) return;
    if (db.shadowMode) {
      for (const { candidates } of batch) for (const { item, historical, verified } of candidates.values()) {
        this._recordShadow({ action: historical ? 'skip_historical_completed' : verified ? 'would_discover' : 'skip_unverified',
          delegationId: item.id, topicId: item.topicId, coordinatorAgent: item.agentName });
        if (verified) { this.shadow.set(item.id, item); await this.check(item.id); }
      }
      return;
    }
    const committed = await db.write(() => {
      if (!db.live) return;
      const apply = [], matches = [], recheck = new Set();
      for (const { info, stamp: version, candidates, previous } of batch) {
        const { scope } = info;
        const disk = db.one('SELECT stamp FROM topic_marks WHERE topic_key=?', scope)?.stamp;
        if ((this.cache.get(scope) || disk) !== previous && (this.cache.get(scope) || disk) !== version) continue;
        const start = db.changes;
        for (const old of db.all("SELECT delegation_id FROM evidence WHERE topic_key=? AND kind='candidate'", scope)) {
          if (!candidates.has(old.delegation_id)) db.run('DELETE FROM evidence WHERE delegation_id=? AND topic_key=?', old.delegation_id, scope);
        }
        for (const [id, { item, initial, verified, historical, resultStamp, proof, msg }] of candidates) {
          if (db.entry(id) || db.hasTombstone(id)) continue;
          if (!verified) {
            const added = db.run(`INSERT INTO evidence VALUES(?,?,'candidate',?,?) ON CONFLICT(delegation_id,evidence_key)
              DO UPDATE SET data_json=excluded.data_json WHERE data_json<>excluded.data_json`,
            id, scope, scope, JSON.stringify({ msg, historical, initial, resultStamp }));
            if (added && !historical && db.one("SELECT 1 FROM evidence WHERE delegation_id=? AND kind='result'", id))
              recheck.add(id);
            continue;
          }
          db.put(item);
          db.run('DELETE FROM evidence WHERE delegation_id=?', id);
          if (proof) matches.push([id, proof]);
        }
        const save = !disk || db.changes !== start;
        if (save) db.markTopic(scope, version);
        apply.push({ scope, version, save });
      }
      if (ready) {
        db.set('historyReady', true);
        if (!db.get('firstBaselineMs')) db.set('firstBaselineMs', this.startedAt);
      }
      return { apply, matches, recheck };
    });
    if (!committed) return;
    for (const { scope, version, save } of committed.apply) {
      this.cache.set(scope, version);
      if (save) this.dirty.delete(scope);
      else this.dirty.set(scope, version);
    }
    // The result may have arrived while this history was awaiting validation.
    // Revisit it outside the path lock; pairing can re-enter the same history.
    for (const id of committed.recheck) this.later(this._resultPath(id));
    for (const [id, proof] of committed.matches) await this._readResult(this._resultPath(id), false, proof);
    if (this.verifyDelegation) for (const { info, candidates } of batch) {
      const ids = [...candidates.values()].filter(c => !c.verified && !c.historical).map(c => c.item.id);
      if (!ids.length) {
        this.clock.cancel('verify:' + info.scope);
        this.hot.delete(info.scope);
      } else this.retryVerification(info, ids);
    }
  }

  retryVerification(info, ids) {
    const { scope } = info;
    const until = this.hot.get(scope) ?? Date.now() + this.discoverWindowMs;
    this.hot.set(scope, until);
    const due = Date.now() + this.pollIntervalMs;
    if (due > until) return;
    this.clock.at('verify:' + scope, due, async() => {
      if (!this.started || !this.ledger.live) return;
      const ready = new Set();
      for (const id of ids) {
        if (!this.ledger.one("SELECT 1 FROM evidence WHERE delegation_id=? AND topic_key=?", id, scope)) continue;
        try { if (await this.verifyDelegation(id)) ready.add(id); }
        catch { /* keep the existing unverified evidence */ }
      }
      if (ready.size) await this.scan(info, true, undefined, false, ready);
      else this.retryVerification(info, ids);
    });
  }

  check(id, lookup = true) { return this._readResult(this._resultPath(id), lookup); }
  resultDocument(file, before) {
    // Only serialize the file read: pairing may need to revisit the owning history.
    return this.files.run('result:' + file, true, () => readJson(file, before));
  }
  async _readResult(file, lookup = true, stable) {
    const db = this.ledger;
    const name = resultName.exec(path.basename(file));
    if (!name || !db.enabled) return false;
    const id = name[1];
    const row = db.entry(id);
    if (row && (row.status !== 'pending' || row.source !== 'AgentAssistant')) return false;
    const record = stable || await this.resultDocument(file);
    if (!record) return false;
    if (record.partial) { this.later(file, null, true); return false; }
    this.retries.delete(file);
    const result = record.value;
    const status = normalizeStatus(result?.status || result?.state);
    if (!TERMINAL.has(status) || !resultMatches(id, result)) return false;
    const item = unpack(row) || this.shadow.get(id);
    if (!item) {
      if (!lookup || !this.autoDiscover || db.hasTombstone(id)) return false;
      for (const evidence of db.all("SELECT topic_key FROM evidence WHERE delegation_id=? AND kind='candidate'", id)) {
        const [, owner, topic] = JSON.parse(evidence.topic_key);
        await this.scan(topicFor(owner, topic), true);
        if (db.entry(id)) break;
      }
      if (!db.entry(id) && db.live) await db.write(() => {
        if (!db.entry(id) && db.live) db.run(`INSERT INTO evidence VALUES(?,'file','result',NULL,?)
          ON CONFLICT(delegation_id,evidence_key) DO UPDATE SET data_json=excluded.data_json
          WHERE data_json<>excluded.data_json`, id, JSON.stringify({ stamp: record.stamp, status }));
      });
      return db.item(id)?.resultRef != null;
    }
    // A v3 archive can leave a tombstone but no earlier entry row in the new database.
    if (item.resultBaseline === record.stamp ||
        (row && (row.generation > 1 || db.hasTombstone(id)) && record.stat.mtimeMs < row.created_ms)) return false;
    const verified = await db.verifyAndSummarizeResult(file, { content: record.raw, fileStat: record.stat });
    if (!verified.ok) return false;
    const { summary: payload, resultRef } = verified;
    if (db.shadowMode) {
      await this.onShadow?.({ delegationId: id, topicId: item.topicId, status });
      this._recordShadow({ action: 'would_settle', delegationId: id, topicId: item.topicId, status, resultRef, summary: payload });
      return false;
    }
    if (!row) return false;
    const next = status === 'completed' && (this.twoStageDelivery || item.requireDeliveryConfirm) ? 'worker_completed' : status;
    await this.emit(row, next, { payload, resultRef, lastError: result.error || (status === 'failed' ? result.message : null) });
    return true;
  }
  async _scanPending(expiredOnly = false) {
    const db = this.ledger;
    if (!db.enabled) return;
    const rows = db.all("SELECT * FROM entries WHERE is_head=1 AND source='AgentAssistant' AND status='pending' AND (?=0 OR timeout_at_ms<=?)",
      Number(expiredOnly), Date.now());
    for (const row of rows) {
      if (this.remote?.owns(row.entry_key)) {
        if (!expiredOnly || !db.live || !await this.remote.deadline(row)) continue;
      } else if (await this.check(row.external_id)) continue;
      if (row.timeout_at_ms == null || row.timeout_at_ms > Date.now()) continue;
      if (db.shadowMode) this._recordShadow({ action: 'would_timeout', delegationId: row.external_id, topicId: row.topic_id });
      else {
        const file = this._resultPath(row.external_id);
        if (this.retries.get(file) && this.retries.get(file) < 5) {
          // Give the writer a bounded chance to finish instead of timing out a partial result.
          await db.write(() => db.run("UPDATE entries SET timeout_at_ms=? WHERE entry_key=? AND is_head=1 AND status='pending'",
            Date.now() + 200, row.entry_key));
        } else await this.emit(row, 'timeout', { lastError: 'AgentAssistant delegation timed out' });
      }
    }
  }
  async emit(row, status, details) {
    const item = unpack(row);
    const event = { eventId: crypto.randomUUID(), entryKey: row.entry_key, source: 'AgentAssistant',
      delegationId: item.id, topicId: item.topicId, agentName: item.agentName, coordinatorAgent: item.coordinatorAgent,
      workerAgent: item.workerAgent, senderName: item.senderName, status, payload: item.payload, resultRef: item.resultRef,
      ...details, timestamp: new Date().toISOString() };
    for (const handler of this.handlers) await handler(event);
  }
}
module.exports = { AgentAssistantAdapter, TERMINAL, normalizeStatus, topicFor };
