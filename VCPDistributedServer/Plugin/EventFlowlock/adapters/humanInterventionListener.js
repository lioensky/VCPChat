'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

class HumanInterventionListener {
  constructor({ ledger, taskScheduler, smartRouter, userDataDir = path.resolve(__dirname, '../../../../AppData/UserData'), pollIntervalMs = 1500, topicHistoryResolver } = {}) {
    Object.assign(this, { ledger, taskScheduler, smartRouter, userDataDir, pollIntervalMs, topicHistoryResolver });
    this.timer = null;
    this.inFlight = null;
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
  async fastForwardTopic(topicId) {
    if (!topicId) return { fastForwarded: false, count: 0 };
    topicId = String(topicId);
    let history;
    try {
      const file = await this._resolve(topicId);
      if (!file) return { fastForwarded: false, count: 0 };
      history = JSON.parse(await fs.readFile(file, 'utf8'));
    } catch { return { fastForwarded: false, count: 0 }; }
    if (!Array.isArray(history)) return { fastForwarded: false, count: 0 };
    const seen = new Set(this.ledger.getHumanCursor(topicId)?.seenIds || []);
    for (const message of history) seen.add(this._messageKey(message));
    await this.ledger.setHumanCursor(topicId, { baselineDone: true, seenIds: [...seen] });
    return { fastForwarded: true, count: seen.size };
  }
  poll() {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this._poll().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }
  async _poll() {
    if (this.ledger.snapshot().enabled !== true) return;
    const activeTasks = [...this.taskScheduler.tasks.values()]
      .filter(task => !['CLOSED', 'FUSED'].includes(task.status));
    const topics = new Set(activeTasks.map(task => task.topicId || task.context?.topicId).filter(Boolean));
    for (const topicId of topics) {
      const minCreatedAt = activeTasks
        .filter(task => (task.topicId || task.context?.topicId) === topicId && Number.isFinite(task.createdAt))
        .reduce((min, task) => Math.min(min, task.createdAt), Infinity);
      const file = await this._resolve(String(topicId));
      if (!file) continue;
      let history;
      try { history = JSON.parse(await fs.readFile(file, 'utf8')); } catch { continue; }
      if (!Array.isArray(history)) continue;
      const keys = history.map(message => this._messageKey(message));
      const cursor = this.ledger.getHumanCursor(topicId);
      const seen = new Set(cursor?.seenIds || []);
      if (!cursor?.baselineDone) {
        await this.ledger.setHumanCursor(topicId, { baselineDone: true, seenIds: keys });
        continue;
      }
      for (let i = 0; i < history.length; i++) {
        if (seen.has(keys[i])) continue;
        seen.add(keys[i]);
        // Commit before delivery: retries or process restarts cannot replay user commands.
        await this.ledger.setHumanCursor(topicId, { baselineDone: true, seenIds: [...seen] });
        const message = history[i];
        if (message?.role !== 'user' || typeof message.content !== 'string' || !message.content.trim()) continue;
        const messageTs = this._parseTimestamp(message.timestamp);
        if (Number.isFinite(minCreatedAt) && messageTs !== null && messageTs < minCreatedAt) continue;
        await this.smartRouter.handleHumanIntervention(message.content, { topicId, at: messageTs || Date.now() });
      }
    }
  }
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.poll().catch(() => {}); }, Math.max(10, Number(this.pollIntervalMs) || 1500));
    this.timer.unref?.();
  }
  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.inFlight;
  }
}
module.exports = { HumanInterventionListener };
