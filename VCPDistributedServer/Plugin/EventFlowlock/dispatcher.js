'use strict';

const crypto = require('node:crypto');
const { normalizeStatus } = require('./adapters/agentAssistantAdapter');
const { extractTailSummary } = require('./ledger');

const SUCCESS = new Set(['completed', 'worker_completed']);
const FAILURE = new Set(['failed', 'timeout', 'interrupted']);

function compactEvent(event) {
  let summary = event?.payload;
  if (typeof summary !== 'string') summary = JSON.stringify(summary ?? '');
  return {
    eventId: event?.eventId || null,
    source: event?.source || null,
    delegationId: event?.delegationId || event?.id || null,
    topicId: event?.topicId || null,
    agentName: event?.agentName || null,
    coordinatorAgent: event?.coordinatorAgent || null,
    workerAgent: event?.workerAgent || null,
    senderName: event?.senderName || null,
    resultRef: event?.resultRef ? { path: event.resultRef.path, size: event.resultRef.size, sha256: event.resultRef.sha256 } : null,
    status: event?.status || null,
    payload: extractTailSummary(summary, 400),
    timestamp: event?.timestamp || null,
  };
}

class WakeupDispatcher {
  constructor({
    ledger,
    wakeTopic,
    takeoverTopic = null,
    isTopicBusy = async () => false,
    notifyUser = async () => {},
    postForumTicket,
    leaseTtlMs = 30000,
    backoffBaseMs = null,
    backoffMaxMs = 30000,
    maxDeferMs = 600000,
    maxDeferredQueue = 200,
    maxTakeoverAttempts = 2,
    maxTakeoverReleaseAttempts = 3,
  } = {}) {
    if (!ledger || typeof wakeTopic !== 'function') throw new TypeError('ledger and wakeTopic are required');
    Object.assign(this, { ledger, wakeTopic, takeoverTopic, isTopicBusy, notifyUser, postForumTicket });
    this.leaseTtlMs = Math.max(1, Number(leaseTtlMs) || 30000);
    this.backoffMs = Math.max(1, Number(backoffBaseMs) || Math.min(1000, this.leaseTtlMs));
    this.backoffMaxMs = Math.max(this.backoffMs, Number(backoffMaxMs) || 30000);
    this.maxDeferMs = Math.max(1, Number(maxDeferMs) || 600000);
    this.maxDeferredQueue = Math.max(1, Number(maxDeferredQueue) || 200);
    this.maxTakeoverAttempts = Math.max(1, Number(maxTakeoverAttempts) || 2);
    this.maxTakeoverReleaseAttempts = Math.max(1, Number(maxTakeoverReleaseAttempts) || 3);
    this.owner = crypto.randomUUID();
    this.topics = new Set();
    this.active = new Set();
    this.takeovers = new Set();
    this.pendingTakeoverReleases = new Map();
    this.timers = new Map();
    this.deferState = new Map();
    this.shadowLog = [];
    this.busyDeferredCount = 0;
    this.stopped = false;
  }

  getShadowLog() {
    return this.shadowLog.slice();
  }

  _recordShadow(record) {
    this.shadowLog.push({ ...record, at: new Date().toISOString() });
    if (this.shadowLog.length > 200) this.shadowLog.shift();
  }

  getStats() {
    return {
      busyDeferred: this.busyDeferredCount,
      activeTopics: this.topics.size,
      pendingTimers: this.timers.size,
      trackedDefers: this.deferState.size,
    };
  }

  _isBusyResult(result) {
    if (!result || typeof result !== 'object') return false;
    if (result.busy === true) return true;
    const status = String(result.status || '').toLowerCase();
    const code = String(result.code || result.reason || '').toUpperCase();
    if (status === 'busy' || code === 'TOPIC_BUSY' || code === 'AGENT_BUSY') return true;
    return /topic_busy|agent_busy|\bbusy\b|占线/i.test(String(result.message || result.error || ''));
  }

  _isBusyError(error) {
    if (!error) return false;
    const code = String(error.code || '').toUpperCase();
    if (error.busy === true || code === 'TOPIC_BUSY' || code === 'AGENT_BUSY') return true;
    return /topic_busy|agent_busy|\bbusy\b|占线/i.test(String(error.message || error));
  }

  _entry(id) { return this.ledger.snapshot().entries.find(entry => entry.id === id); }
  _key(event) { return String(event.eventId || `${event.status}:${event.timestamp || ''}`); }
  async _write(id, key, record) {
    const updated = await this.ledger.updateDispatch(id, key, record, {
      token: record.lease?.token, insertOnly: !record.lease
    });
    if (!updated && record.lease) throw new Error('Dispatch lease lost');
  }

  async claim(id, key, event) {
    const result = await this.ledger.claimLease(id, {
      key, owner: this.owner, leaseId: crypto.randomUUID(),
      leaseTtlMs: this.leaseTtlMs, patch: { event: compactEvent(event) }
    });
    return result.acquired === true ? result.entry : null;
  }
  async confirm(id, key, record) {
    const updated = await this.ledger.updateDispatch(id, key,
      { ...record, lease: null, confirmed: true }, { token: record.lease?.token });
    if (!updated) throw new Error('Dispatch lease lost');
  }
  async release(id, key, record) {
    await this.ledger.updateDispatch(id, key, { ...record, lease: null }, { token: record.lease?.token });
  }

  _buildTakeoverMessage(id, topicId, event, entry) {
    let rawSummary = event.payload;
    if (typeof rawSummary !== 'string') rawSummary = JSON.stringify(rawSummary ?? '');
    const coordinator = String(entry?.coordinatorAgent || event.coordinatorAgent || entry?.agentName || event.agentName || '').trim();
    const refPath = entry?.resultRef?.path || event.resultRef?.path || '';
    const tail = extractTailSummary(rawSummary, 220);
    const refPart = refPath ? `\n- 产物路径：${refPath}` : '';
    return `[EventFlowlock 旁路接管] 原话题（${topicId}）持续繁忙超限，已自动分流至本独立话题由 ${coordinator || '统筹 Agent'} 接管收口。\n- 单号：${id}\n- 状态：${event.status}${refPart}\n- 摘要：${tail}\n- 要求：请核验真实产物并完成交付，随后调用 EventFlowlock.MarkDelivered 结案，并将 3 行结论回贴原话题。`;
  }

  async _expireDeferred(event, state) {
    const id = event.delegationId || event.id;
    if (this.takeovers.has(id)) return;
    this.takeovers.add(id);
    try {
      return await this._expireDeferredOnce(event, state);
    } finally {
      this.takeovers.delete(id);
    }
  }

  async _expireDeferredOnce(event, state) {
    const id = event.delegationId || event.id;
    const key = this._key(event);
    const topicId = event.topicId || this._entry(id)?.topicId || null;
    const token = `${id}:${key}`;
    this.deferState.delete(token);
    if (this.stopped) return;
    const current = this._entry(id);
    if (!current || ['delivered', 'cancelled', 'exhausted', 'deferred_expired'].includes(current.status)) return;
    if (this.ledger.snapshot().shadowMode === true) {
      this._recordShadow({
        action: 'would_auto_takeover',
        delegationId: id,
        topicId,
        attempts: state.attempts,
        coordinatorAgent: current.coordinatorAgent || current.agentName || null,
      });
      return;
    }

    let takeoverError = null;
    let skipTakeover = false;
    if (this.pendingTakeoverReleases.has(id) && typeof this.ledger.releaseTakeover === 'function') {
      const pending = this.pendingTakeoverReleases.get(id);
      takeoverError = pending.error;
      try {
        await this.ledger.releaseTakeover(id, { error: pending.error });
        this.pendingTakeoverReleases.delete(id);
        if (pending.claimAttempt >= pending.maxAttempts) skipTakeover = true;
      } catch (releaseErr) {
        pending.releaseAttempts += 1;
        this._recordShadow({
          action: 'takeover_release_error',
          delegationId: id,
          topicId,
          error: String(releaseErr?.message || releaseErr),
          releaseAttempts: pending.releaseAttempts,
          maxReleaseAttempts: this.maxTakeoverReleaseAttempts,
        });
        if (pending.releaseAttempts < this.maxTakeoverReleaseAttempts) {
          this._scheduleTakeoverRetry(token, event, state);
          return;
        }
        this.pendingTakeoverReleases.delete(id);
        this._recordShadow({
          action: 'takeover_release_exhausted',
          delegationId: id,
          topicId,
          error: String(releaseErr?.message || releaseErr),
          releaseAttempts: pending.releaseAttempts,
        });
        skipTakeover = true;
      }
    }

    if (!skipTakeover && typeof this.takeoverTopic === 'function') {
      let claim = null;
      if (typeof this.ledger.claimTakeover === 'function') {
        claim = await this.ledger.claimTakeover(id, { maxAttempts: this.maxTakeoverAttempts });
        if (claim.reason === 'missing') throw new Error('Takeover lock entry missing');
        if (claim.reason === 'terminal' || claim.reason === 'in_flight') return;
      } else if (current.takeoverAttempted !== true) {
        const locked = await this.ledger.markStatus(id, current.status, { takeoverAttempted: true });
        if (!locked) throw new Error('Takeover lock entry missing');
        claim = { acquired: true, attempt: 1, maxAttempts: 1 };
      }

      if (claim?.acquired === true) {
        try {
          const message = this._buildTakeoverMessage(id, topicId, event, current);
          const result = await this.takeoverTopic({ id, topicId, event, entry: current, message, attempts: state.attempts });
          if (result && result !== false && result.ok !== false && !result.isError && result.status !== 'error') {
            const takeoverTopicId = result.topic_id || result.topicId || result.new_topic_id || null;
            const patch = {
              takeoverInFlight: false,
              takeoverAttempted: true,
              takeoverTopicId,
              takeoverAt: new Date().toISOString(),
              deferredAttempts: state.attempts,
            };
            const nextStatus = (current.status === 'worker_completed' || current.requireDeliveryConfirm) ? 'review_pending' : current.status;
            const updated = await this.ledger.markStatus(id, nextStatus, patch);
            if (!updated) throw new Error('Takeover status persistence failed');
            const existingRecord = this._entry(id)?.dispatchRecords?.[key];
            if (existingRecord?.lease?.token) {
              await this.confirm(id, key, { ...existingRecord, takeoverTopicId });
            } else {
              await this._write(id, key, { event: compactEvent(event), confirmed: true, lease: null, takeoverTopicId });
            }
            return;
          }
          takeoverError = result?.error || 'takeover rejected';
        } catch (err) {
          takeoverError = err?.message || String(err);
        }
        let releaseFailed = false;
        if (typeof this.ledger.releaseTakeover === 'function') {
          try {
            await this.ledger.releaseTakeover(id, { error: takeoverError });
            this.pendingTakeoverReleases.delete(id);
          } catch (releaseErr) {
            releaseFailed = true;
            const prev = this.pendingTakeoverReleases.get(id);
            const releaseAttempts = (prev?.releaseAttempts || 0) + 1;
            this._recordShadow({
              action: 'takeover_release_error',
              delegationId: id,
              topicId,
              error: String(releaseErr?.message || releaseErr),
              releaseAttempts,
              maxReleaseAttempts: this.maxTakeoverReleaseAttempts,
            });
            if (releaseAttempts < this.maxTakeoverReleaseAttempts) {
              this.pendingTakeoverReleases.set(id, {
                error: takeoverError,
                releaseAttempts,
                claimAttempt: claim.attempt,
                maxAttempts: claim.maxAttempts,
              });
              this._scheduleTakeoverRetry(token, event, state);
              return;
            }
            this.pendingTakeoverReleases.delete(id);
            this._recordShadow({
              action: 'takeover_release_exhausted',
              delegationId: id,
              topicId,
              error: String(releaseErr?.message || releaseErr),
              releaseAttempts,
            });
          }
        }
        if (!releaseFailed && claim.attempt < claim.maxAttempts) {
          this._scheduleTakeoverRetry(token, event, state);
          return;
        }
      }
    }

    const reason = takeoverError
      ? `Wakeup deferred TTL exceeded (${state.attempts} attempts); bypass takeover failed: ${takeoverError}`
      : `Wakeup deferred TTL exceeded after ${state.attempts} attempts`;
    const expired = await this.ledger.markStatus(id, 'deferred_expired', {
      takeoverInFlight: false,
      lastError: reason,
      deferredAttempts: state.attempts,
    });
    if (!expired) throw new Error('Deferred expiry entry missing');

    let ticketPosted = false;
    if (typeof this.postForumTicket === 'function') {
      try {
        await this.postForumTicket({
          board: '故障与巡航工单',
          title: `[已熔断] EventFlowlock 旁路接管失败 ${String(id).slice(0, 48)}`,
          content: `原话题：${topicId}\n单号：${id}\n退避次数：${state.attempts}\n原因：${reason}\n已自动转入 deferred_expired，交由 VCP 自治巡航异步排障。`,
          delegationId: id,
          topicId,
        });
        ticketPosted = true;
      } catch { /* fallback below */ }
    }
    if (!ticketPosted) {
      await this.notifyUser({
        title: `[自治兜底失败] ${String(id).slice(0, 60)}`,
        message: `原话题持续繁忙且旁路接管/巡航工单均不可用（${reason}），已转入 deferred_expired。`,
        delegationId: id,
        topicId,
      }).catch(() => {});
    }
  }

  _scheduleTakeoverRetry(token, event, state) {
    if (this.stopped || this.timers.has(token)) return false;
    const id = event.delegationId || event.id;
    const retryTimer = setTimeout(() => {
      this.timers.delete(token);
      void this._expireDeferred(event, state).catch(error => {
        this._recordShadow({ action: 'autonomous_retry_error', delegationId: id, error: String(error?.message || error) });
      });
    }, this.backoffMs);
    retryTimer.unref?.();
    this.timers.set(token, retryTimer);
    return true;
  }

  _defer(event) {
    const token = `${event.delegationId || event.id}:${this._key(event)}`;
    if (this.stopped || this.timers.has(token)) return;
    const state = this.deferState.get(token) || { attempts: 0, firstDeferredAt: Date.now() };
    const triggerAutonomous = action => {
      void this._expireDeferred(event, state).catch(error => {
        this._recordShadow({
          action,
          delegationId: event.delegationId || event.id,
          error: String(error?.message || error),
        });
      });
    };
    if (Date.now() - state.firstDeferredAt >= this.maxDeferMs) {
      triggerAutonomous('autonomous_ttl_error');
      return;
    }
    if (this.timers.size >= this.maxDeferredQueue) {
      triggerAutonomous('autonomous_overflow_error');
      return;
    }
    const delay = Math.min(this.backoffMaxMs, this.backoffMs * Math.pow(2, Math.min(state.attempts, 10)));
    state.attempts += 1;
    this.deferState.set(token, state);
    const timer = setTimeout(() => {
      this.timers.delete(token);
      this.handleEvent(event).catch(() => this._defer(event));
    }, delay);
    timer.unref?.();
    this.timers.set(token, timer);
  }

  _buildWakeMessage(id, topicId, event, entry) {
    let rawSummary = event.payload;
    if (typeof rawSummary !== 'string') rawSummary = JSON.stringify(rawSummary ?? '');
    const isGroup = String(topicId || '').startsWith('group_topic_');
    const isTwoStage = event.status === 'worker_completed' || entry?.requireDeliveryConfirm === true;
    const coordinator = String(entry?.coordinatorAgent || event.coordinatorAgent || entry?.agentName || event.agentName || '').trim();
    const refPath = entry?.resultRef?.path || event.resultRef?.path || '';
    if (isGroup || isTwoStage) {
      const mention = coordinator && coordinator !== 'EventFlowlock' ? `@${coordinator} ` : '';
      if (SUCCESS.has(event.status)) {
        const prefix = `[EventFlowlock] ${mention}子任务 ${String(id).slice(0, 36)} 已交卷（待审查未交付，勿结束群聊）。摘要：`;
        const refPart = refPath ? `；产物：${refPath}` : '';
        const suffix = '。请核验真实产物并向主人交付，完成后调 MarkDelivered。';
        const tailBudget = Math.max(60, 360 - prefix.length - refPart.length - suffix.length);
        const tail = extractTailSummary(rawSummary, Math.min(160, tailBudget));
        return `${prefix}${tail}${refPart}${suffix}`;
      }
      return `[EventFlowlock] ${mention}子任务 ${String(id).slice(0, 36)} 终态为 ${event.status}（未交付，勿结束群聊）。请核对现场并换方案重派。`.slice(0, 360);
    }
    const shortTail = extractTailSummary(rawSummary, 80);
    return (SUCCESS.has(event.status)
      ? `委托完成：${String(id).slice(0, 32)}；结果：${shortTail}`
      : `委托${event.status}：${String(id).slice(0, 32)}；核对现场并换方案重派。`).slice(0, 120);
  }

  async handleEvent(input) {
    const snapshot = this.ledger.snapshot();
    if (this.stopped || snapshot.enabled !== true) return false;
    const event = { ...input, status: normalizeStatus(input.status) };
    if (!SUCCESS.has(event.status) && !FAILURE.has(event.status)) return false;
    const id = event.delegationId || event.id;
    const entry = this._entry(id);
    const topicId = event.topicId || entry?.topicId;
    if (!entry || !topicId) return false;
    if (entry.status === 'delivered' || entry.status === 'deferred_expired') return false;
    if (snapshot.shadowMode === true) {
      this._recordShadow({
        action: 'would_wake',
        delegationId: id,
        topicId,
        status: event.status,
        coordinatorAgent: entry.coordinatorAgent || entry.agentName || null,
        messagePreview: this._buildWakeMessage(id, topicId, event, entry),
      });
      return false;
    }
    const key = this._key(event);
    if (entry.dispatchRecords?.[key]?.confirmed) return false;
    // Never reclaim a locally in-flight wake, even if its durable lease expires.
    if (this.active.has(id) || this.topics.has(topicId)) {
      this.busyDeferredCount += 1;
      this._defer(event);
      return false;
    }
    this.active.add(id);
    this.topics.add(topicId);
    let record;
    try {
      if (!entry.dispatchRecords?.[key]) await this._write(id, key, { event: compactEvent(event) });
      if (await this.isTopicBusy(topicId)) {
        this.busyDeferredCount += 1;
        this._defer(event);
        return false;
      }
      if (this.stopped || this.ledger.snapshot().enabled !== true) return false;
      record = await this.claim(id, key, event);
      if (!record) { this._defer(event); return false; }
      if (FAILURE.has(event.status) && !record.retryCharged && this._entry(id).status !== 'exhausted') {
        // Persist baseline first: after a crash between increment and receipt, do not charge twice.
        if (record.retryBaseline === undefined) {
          record.retryBaseline = Number(this._entry(id).retryCount) || 0;
          await this._write(id, key, record);
        }
        if ((Number(this._entry(id).retryCount) || 0) <= record.retryBaseline) await this.ledger.incrementRetry(id);
        record.retryCharged = true;
        await this._write(id, key, record);
      }
      if (this._entry(id).status === 'exhausted') {
        const title = `[已熔断] ${String(id).slice(0, 60)}`;
        const previous = Object.values(this._entry(id).dispatchRecords || {});
        if (!record.userNotified && !previous.some(item => item.userNotified)) {
          await this.notifyUser({ title, message: '委托重派达到上限，请人工核对现场。', delegationId: id, topicId });
          record.userNotified = true;
          await this._write(id, key, record);
        }
        if (this.postForumTicket && !record.forumPosted && !previous.some(item => item.forumPosted)) {
          await this.postForumTicket({ board: '故障与巡航工单', title, content: '委托重派达到上限，自动唤醒已停止。', delegationId: id, topicId });
          record.forumPosted = true;
          await this._write(id, key, record);
        }
      } else {
        const latestEntry = this._entry(id) || entry;
        const message = this._buildWakeMessage(id, topicId, event, latestEntry);
        const result = await this.wakeTopic(topicId, message, {
          event: { ...event, coordinatorAgent: latestEntry.coordinatorAgent || event.coordinatorAgent || null, workerAgent: latestEntry.workerAgent || event.workerAgent || null, senderName: latestEntry.senderName || event.senderName || null },
          entry: latestEntry,
          leaseToken: record.lease.token,
        });
        if (this._isBusyResult(result)) {
          this.busyDeferredCount += 1;
          await this.release(id, key, record);
          this._defer(event);
          return false;
        }
        if (result === false || result?.isError || result?.status === 'error') throw new Error('Wake rejected');
        if (latestEntry.status === 'worker_completed') {
          await this.ledger.markStatus(id, 'review_pending');
        }
      }
      await this.confirm(id, key, record);
      this.deferState.delete(`${id}:${key}`);
      return true;
    } catch (error) {
      if (this._isBusyError(error)) this.busyDeferredCount += 1;
      if (record) await this.release(id, key, record);
      this._defer(event);
      return false;
    } finally {
      this.active.delete(id);
      this.topics.delete(topicId);
    }
  }

  resume() {
    this.stopped = false;
    for (const entry of this.ledger.snapshot().entries) {
      for (const record of Object.values(entry.dispatchRecords || {})) {
        if (!record.confirmed && record.event) this._defer(record.event);
      }
    }
  }
  stop() {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.deferState.clear();
  }
}

module.exports = { WakeupDispatcher };
