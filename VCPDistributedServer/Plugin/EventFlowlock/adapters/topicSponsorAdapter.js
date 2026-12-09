'use strict';

const { normalizeStatus } = require('./agentAssistantAdapter');
const TERMINAL = new Set(['completed', 'failed', 'timeout', 'cancelled', 'interrupted', 'exhausted']);

class TopicSponsorAdapter {
  constructor({ ledger, topicSponsor, fetchTopicReplies, pollIntervalMs = 5000 } = {}) {
    if (!ledger) throw new TypeError('ledger is required');
    this.ledger = ledger;
    this.fetchTopicReplies = fetchTopicReplies;
    this.topicSponsor = topicSponsor;
    this.replyHandler = reply => { void this.notifyTopicReply(reply).catch(() => {}); };
    this.polling = false;
    this.pollIntervalMs = Math.max(100, Number(pollIntervalMs) || 5000);
    this.handlers = new Set();
    this.seen = new Set();
    this.timer = null;
    this.running = false;
    this.started = false;
  }
  onEvent(fn) {
    if (typeof fn !== 'function') throw new TypeError('fn must be a function');
    this.handlers.add(fn);
    return () => this.handlers.delete(fn);
  }
  async notifyTopicReply(reply = {}) {
    if (!this.running && this.started) return false;
    const status = normalizeStatus(reply.status);
    if (!TERMINAL.has(status)) return false;
    const entries = this.ledger.snapshot().entries;
    const entry = entries.find(item => {
      if (item.source !== 'TopicSponsor' || item.status !== 'pending') return false;
      const byDelegation = Boolean(reply.delegationId && item.id === reply.delegationId);
      const byChild = Boolean(!reply.delegationId && reply.childTopicId && (item.childTopicId || item.id) === reply.childTopicId);
      const byTopicAsChild = Boolean(!reply.delegationId && !reply.childTopicId && reply.topicId && item.childTopicId === reply.topicId);
      if (!(byDelegation || byChild || byTopicAsChild)) return false;
      return !reply.topicId || byTopicAsChild || item.topicId === reply.topicId;
    });
    if (!entry) return false;
    const eventId = String(reply.messageId || `${entry.id}:${status}`);
    const dedupeKey = `${entry.id}:${eventId}`;
    if (this.seen.has(dedupeKey)) return false;
    const updated = await this.ledger.markStatus(entry.id, status, { lastError: status === 'failed' ? (reply.summary || null) : null });
    if (!updated || (this.started && !this.running)) return false;
    this.seen.add(dedupeKey);
    const event = { eventId, source: 'TopicSponsor', delegationId: entry.id, topicId: entry.topicId,
      agentName: reply.senderName || entry.agentName, status,
      payload: reply.payload ?? reply.summary ?? null, timestamp: new Date().toISOString() };
    for (const handler of this.handlers) { if (this.started && !this.running) break; try { await handler(event); } catch { /* isolate */ } }
    return true;
  }
  async _poll() {
    if (!this.running || !this.fetchTopicReplies || this.polling) return;
    this.polling = true;
    try {
      const replies = await this.fetchTopicReplies(this.ledger.snapshot().entries.filter(e => e.source === 'TopicSponsor' && e.status === 'pending'));
      if (!this.running) return;
      for (const reply of replies || []) { if (!this.running) break; await this.notifyTopicReply(reply); }
    } catch { /* transient host errors are retried next tick */ }
    finally { this.polling = false; }
  }
  start() {
    if (this.running) return;
    this.running = true;
    this.started = true;
    this.topicSponsor?.events?.on?.('reply', this.replyHandler);
    if (this.fetchTopicReplies) { this.timer = setInterval(() => this._poll(), this.pollIntervalMs); this.timer.unref?.(); void this._poll(); }
  }
  stop() {
    this.running = false;
    const events = this.topicSponsor?.events;
    if (events?.off) events.off('reply', this.replyHandler);
    else events?.removeListener?.('reply', this.replyHandler);
    if (this.timer) clearInterval(this.timer);
    this.timer = null; this.handlers.clear();
  }
}
module.exports = { TopicSponsorAdapter };
