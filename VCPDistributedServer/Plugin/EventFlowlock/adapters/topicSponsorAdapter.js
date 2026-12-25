'use strict';

const { normalizeStatus } = require('./agentAssistantAdapter');
const TERMINAL = new Set(['completed', 'failed', 'timeout', 'cancelled', 'interrupted', 'exhausted']);

class TopicSponsorAdapter {
  constructor({ ledger, clock, topicSponsor, fetchTopicReplies, pollIntervalMs = 5000 } = {}) {
    if (!ledger) throw new TypeError('ledger is required');
    this.ledger = ledger;
    this.clock = clock;
    this.fetchTopicReplies = fetchTopicReplies;
    this.topicSponsor = topicSponsor;
    this.replyHandler = reply => { const p = this.notifyTopicReply(reply); (this.clock?.watch(p) || p).catch(() => {}); };
    this.polling = false;
    this.pollIntervalMs = Math.max(100, Number(pollIntervalMs) || 5000);
    this.handlers = new Set();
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
    const entries = this.ledger.getPending('TopicSponsor');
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
    const event = { eventId, source: 'TopicSponsor', delegationId: entry.id, topicId: entry.topicId,
      lastError: status === 'failed' ? reply.summary : null, agentName: reply.senderName || entry.agentName, status,
      payload: reply.payload ?? reply.summary ?? null, timestamp: new Date().toISOString() };
    for (const handler of this.handlers) { if (this.started && !this.running) break; await handler(event); }
    return true;
  }
  async _poll() {
    if (!this.running || !this.fetchTopicReplies || this.polling) return;
    this.polling = true;
    try {
      const replies = await this.fetchTopicReplies(this.ledger.getPending('TopicSponsor'));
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
  }
  stop() {
    this.running = false;
    const events = this.topicSponsor?.events;
    if (events?.off) events.off('reply', this.replyHandler);
    else events?.removeListener?.('reply', this.replyHandler);
    this.handlers.clear();
  }
}
module.exports = { TopicSponsorAdapter };
