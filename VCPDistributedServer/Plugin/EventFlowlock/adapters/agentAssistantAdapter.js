'use strict';

const fs = require('node:fs');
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

function messageCursorKey(message, index) {
  if (message?.id) return `id:${String(message.id)}`;
  const hash = crypto.createHash('sha1').update(String(message?.content || '')).digest('hex').slice(0, 12);
  return `hash:${index}:${hash}`;
}

class AgentAssistantAdapter {
  constructor({
    ledger,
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
    this.delivered = new Set();
    this.historyMtimeCache = new Map();
    this.shadowLog = [];
    this.startedAt = Date.now();
    this.watchHandle = null;
    this.timer = null;
    this.debounceTimers = new Map();
    this.started = false;
    this.stopping = false;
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

  async start() {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    this.startedAt = Date.now();
    await fsp.mkdir(this.asyncResultsDir, { recursive: true });
    try {
      this.watchHandle = fs.watch(this.asyncResultsDir, (event, filename) => {
        const name = filename && filename.toString();
        if (!name || !/^AgentAssistant-.+\.json$/i.test(name)) return;
        clearTimeout(this.debounceTimers.get(name));
        const timer = setTimeout(() => {
          this.debounceTimers.delete(name);
          this._readResult(path.join(this.asyncResultsDir, name)).catch(() => {});
        }, this.debounceMs);
        this.debounceTimers.set(name, timer);
      });
      this.watchHandle.on('error', () => { this.watchHandle?.close(); this.watchHandle = null; });
    } catch { this.watchHandle = null; }

    const pending = (await this.ledger.getPending()).filter(item => !item.source || item.source === 'AgentAssistant');
    // Resolve durable results before marking remaining work interrupted.
    for (const item of pending) await this._readResult(this._resultPath(item.id));
    if (!this.ledger.snapshot().shadowMode) {
      await this.ledger.markPendingAsInterruptedOnBoot({ source: 'AgentAssistant' });
      for (const item of pending) {
        const current = this.ledger.snapshot().entries.find(entry => entry.id === item.id);
        if (current?.status === 'interrupted') this._emitFor(current, 'interrupted', current.payload);
      }
    }
    await this._scanPending();
    this.timer = setInterval(() => this._scanPending().catch(() => {}), this.pollIntervalMs);
    this.timer.unref?.();
  }

  async stop() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.watchHandle) this.watchHandle.close();
    this.watchHandle = null;
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
    this.started = false;
  }

  _resultPath(id) { return path.join(this.asyncResultsDir, `AgentAssistant-${id}.json`); }

  async _discoverPendingFromTopics() {
    if (!this.autoDiscover || !this.userDataDir || this.stopping) return 0;
    let owners;
    try { owners = await fsp.readdir(this.userDataDir, { withFileTypes: true }); } catch { return 0; }
    const snapshot = this.ledger.snapshot();
    const shadowMode = snapshot.shadowMode === true;
    const existingIds = new Set(snapshot.entries.map(item => item.id));
    let discovered = 0;

    for (const owner of owners) {
      if (!owner.isDirectory()) continue;
      const topicsDir = path.join(this.userDataDir, owner.name, 'topics');
      let topics;
      try { topics = await fsp.readdir(topicsDir, { withFileTypes: true }); } catch { continue; }
      for (const topic of topics) {
        if (!topic.isDirectory()) continue;
        const histPath = path.join(topicsDir, topic.name, 'history.json');
        let st;
        try { st = await fsp.stat(histPath); } catch { continue; }
        // Unverified placeholders may only gain a result file later; never short-circuit by mtime alone.
        this.historyMtimeCache.set(histPath, st.mtimeMs);

        let text;
        try { text = await fsp.readFile(histPath, 'utf8'); } catch { continue; }
        let history;
        try { history = JSON.parse(text); } catch { continue; }
        if (!Array.isArray(history)) continue;

        const cursor = typeof this.ledger.getTopicCursor === 'function' ? this.ledger.getTopicCursor(topic.name) : null;
        const seenSet = new Set(Array.isArray(cursor?.seenIds) ? cursor.seenIds : []);
        const isBaseline = !cursor?.baselineDone;
        let cursorDirty = isBaseline;
        let lastKey = cursor?.lastMessageId || null;
        const isGroupTopic = /^(?:_Group_|group_topic_)/i.test(topic.name);

        for (let idx = 0; idx < history.length; idx += 1) {
          const message = history[idx];
          const mKey = messageCursorKey(message, idx);
          lastKey = mKey;
          if (seenSet.has(mKey)) continue;
          seenSet.add(mKey);
          cursorDirty = true;

          if (message?.role !== 'assistant' || typeof message.content !== 'string') continue;
          const cleaned = stripNonLiveText(message.content);
          if (!cleaned.includes('VCP_ASYNC_RESULT::AgentAssistant::')) continue;

          const messageAgent = String(message.name || message.maid || message.agentId || '').trim();
          // Group owner directories do not identify the speaker; anonymous entries are never wakeable.
          if (owner.name.startsWith('_Group_') && !messageAgent) continue;
          const coordinatorAgent = messageAgent || (!isGroupTopic ? owner.name : '') || null;
          // Unverified group speakers must never become wakeable ledger entries.
          if (isGroupTopic && !coordinatorAgent) continue;

          ASYNC_PLACEHOLDER_RE.lastIndex = 0;
          let match;
          while ((match = ASYNC_PLACEHOLDER_RE.exec(cleaned)) !== null) {
            const [, delegationId] = match;
            if (!delegationId || existingIds.has(delegationId)) continue;
            if (typeof this.ledger.hasTombstone === 'function' && this.ledger.hasTombstone(delegationId)) continue;

            const resultStat = await fsp.stat(this._resultPath(delegationId)).catch(() => null);
            let verified = false;
            if (resultStat?.isFile?.()) {
              if (resultStat.mtimeMs < this.startedAt) {
                if (shadowMode) this._recordShadow({ action: 'skip_historical_completed', delegationId, topicId: topic.name });
                continue;
              }
              verified = true;
            } else if (this.verifyDelegation) {
              verified = Boolean(await this.verifyDelegation(delegationId));
            } else if (!isBaseline && !this.strictTruthSource) {
              verified = REAL_DELEGATION_ID_RE.test(delegationId);
            }

            if (!verified) {
              seenSet.delete(mKey);
              if (shadowMode) this._recordShadow({ action: 'skip_unverified', delegationId, topicId: topic.name, isBaseline });
              continue;
            }

            existingIds.add(delegationId);
            if (shadowMode) {
              this._recordShadow({ action: 'would_discover', delegationId, topicId: topic.name, coordinatorAgent });
              discovered += 1;
              continue;
            }
            await this.ledger.upsert({
              id: delegationId,
              source: 'AgentAssistant',
              topicId: topic.name,
              agentName: coordinatorAgent,
              coordinatorAgent,
              status: 'pending',
              timeoutMs: this.timeoutMs,
              requireDeliveryConfirm: this.twoStageDelivery || isGroupTopic,
            });
            discovered += 1;
          }
        }

        if (!shadowMode && cursorDirty && typeof this.ledger.setTopicCursor === 'function') {
          await this.ledger.setTopicCursor(topic.name, {
            baselineDone: true,
            lastMessageId: lastKey,
            seenIds: [...seenSet],
          });
        }
      }
    }
    return discovered;
  }

  async _readResult(file) {
    let raw;
    try { raw = await fsp.readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    let result;
    try { result = JSON.parse(raw); } catch { return false; }
    const delegationId = String(result.delegationId || result.requestId || result.id || path.basename(file).replace(/^AgentAssistant-/, '').replace(/\.json$/i, ''));
    const status = normalizeStatus(result.status || result.state);
    if (!TERMINAL.has(status)) return false;
    if (typeof this.ledger.hasTombstone === 'function' && this.ledger.hasTombstone(delegationId)) return false;

    const snapshot = this.ledger.snapshot();
    const shadowMode = snapshot.shadowMode === true;
    let entry = snapshot.entries.find(item => item.id === delegationId);
    if (!entry && this.autoDiscover) {
      await this._discoverPendingFromTopics({ force: true });
      entry = this.ledger.snapshot().entries.find(item => item.id === delegationId);
    }
    if (!entry || entry.status !== 'pending' || (entry.source && entry.source !== 'AgentAssistant')) return false;

    let payload = result.payload ?? result.result ?? result.message ?? null;
    let resultRef = null;
    if (typeof this.ledger.verifyAndSummarizeResult === 'function') {
      const verified = await this.ledger.verifyAndSummarizeResult(file, { maxSummaryChars: 400 });
      if (!verified.ok) return false;
      payload = verified.summary || (typeof payload === 'string' ? payload.slice(0, 400) : payload);
      resultRef = verified.resultRef;
    }

    if (shadowMode) {
      this._recordShadow({ action: 'would_settle', delegationId, topicId: entry.topicId, status, resultRef, summary: payload });
      return false;
    }

    const nextStatus = status === 'completed' && (this.twoStageDelivery || entry.requireDeliveryConfirm === true)
      ? 'worker_completed'
      : status;
    const updated = await this.ledger.markStatus(delegationId, nextStatus, {
      payload,
      resultRef,
      lastError: result.error || (status === 'failed' ? result.message || null : null),
    }, { expectedStatuses: ['pending'] });
    if (!updated) return false;
    this._emitFor(updated, nextStatus, updated.payload);
    return true;
  }

  async _scanPending() {
    if (this.stopping) return;
    if (this.autoDiscover) await this._discoverPendingFromTopics();
    const shadowMode = this.ledger.snapshot().shadowMode === true;
    for (const item of await this.ledger.getPending()) {
      if (item.source && item.source !== 'AgentAssistant') continue;
      if (await this._readResult(this._resultPath(item.id))) continue;
      const started = Date.parse(item.createdAt || item.startedAt || item.updatedAt || 0);
      const limit = Number(item.timeoutMs) > 0 ? Number(item.timeoutMs) : this.timeoutMs;
      if (started && Date.now() - started >= limit) {
        if (shadowMode) {
          this._recordShadow({ action: 'would_timeout', delegationId: item.id, topicId: item.topicId });
          continue;
        }
        const updated = await this.ledger.markStatus(
          item.id,
          'timeout',
          { lastError: 'AgentAssistant delegation timed out' },
          { expectedStatuses: ['pending'] }
        );
        if (updated) this._emitFor(updated, 'timeout', updated.payload);
      }
    }
  }

  _emitFor(entry, status, payload) {
    if (!entry || this.delivered.has(entry.id)) return;
    this.delivered.add(entry.id);
    const event = {
      eventId: crypto.randomUUID(),
      source: 'AgentAssistant',
      delegationId: entry.id,
      topicId: entry.topicId ?? null,
      agentName: entry.agentName ?? null,
      coordinatorAgent: entry.coordinatorAgent ?? entry.agentName ?? null,
      workerAgent: entry.workerAgent ?? null,
      senderName: entry.senderName ?? null,
      resultRef: entry.resultRef ?? null,
      status,
      payload: payload ?? null,
      timestamp: new Date().toISOString(),
    };
    for (const handler of this.handlers) {
      try { handler(event); } catch { /* isolate subscribers */ }
    }
  }
}

module.exports = { AgentAssistantAdapter, TERMINAL, normalizeStatus };