'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { normalizeStatus } = require('./agentAssistantAdapter');
const TERMINAL = new Set(['completed', 'failed', 'timeout', 'cancelled', 'interrupted', 'exhausted']);

class FileSignalAdapter {
  constructor({ ledger, signalDir, pollIntervalMs = 1000, debounceMs = 80, archive = true } = {}) {
    if (!ledger || !signalDir) throw new TypeError('ledger and signalDir are required');
    Object.assign(this, { ledger, signalDir, archive });
    this.pollIntervalMs = Math.max(100, Number(pollIntervalMs) || 1000);
    this.debounceMs = Math.max(0, Number(debounceMs) || 0);
    this.handlers = new Set(); this.seen = new Set(); this.debounceTimers = new Map();
    this.watcher = null; this.timer = null; this.running = false; this.polling = false;
  }
  onEvent(fn) { if (typeof fn !== 'function') throw new TypeError('fn must be a function'); this.handlers.add(fn); return () => this.handlers.delete(fn); }
  async start() {
    if (this.running) return;
    this.running = true;
    await fsp.mkdir(this.signalDir, { recursive: true });
    if (!this.running) return;
    try { this.watcher = fs.watch(this.signalDir, (_event, filename) => { if (!this.running || !filename) return; this._schedule(filename.toString()); }); this.watcher.on('error', () => { this.watcher?.close(); this.watcher = null; }); } catch { this.watcher = null; }
    this.timer = setInterval(() => { if (this.running) void this._poll(); }, this.pollIntervalMs); this.timer.unref?.();
    await this._poll();
  }
  _schedule(filename) {
    const name = path.basename(filename);
    if (name !== filename || name.endsWith('.tmp') || !name.toLowerCase().endsWith('.json')) return;
    clearTimeout(this.debounceTimers.get(name));
    const timer = setTimeout(() => { this.debounceTimers.delete(name); if (this.running) void this._process(name).catch(() => { /* ignore */ }); }, this.debounceMs);
    timer.unref?.(); this.debounceTimers.set(name, timer);
  }
  async _poll() {
    if (!this.running || this.polling) return;
    this.polling = true;
    try {
      const names = await fsp.readdir(this.signalDir, { withFileTypes: true });
      if (!this.running) return;
      for (const item of names) { if (!this.running) break; if (item.isFile()) this._schedule(item.name); }
    } catch { /* ignore */ } finally { this.polling = false; }
  }
  async _process(name) {
    if (!this.running || path.basename(name) !== name || !name.toLowerCase().endsWith('.json')) return false;
    const file = path.join(this.signalDir, name);
    const stat = await fsp.stat(file).catch(() => null);
    if (!this.running || !stat?.isFile()) return false;
    let data;
    try { data = JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return false; }
    if (!this.running) return false;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    const id = String(data.id || data.delegationId || '');
    const topicId = data.topicId && String(data.topicId);
    const status = normalizeStatus(data.status);
    if (!id || !topicId || !TERMINAL.has(status)) return false;
    const eventId = String(data.eventId || `${name}:${id}:${status}`);
    const dedupeKey = `${id}:${eventId}`;
    if (this.seen.has(dedupeKey)) return false;
    const entry = this.ledger.snapshot().entries.find(item => item.id === id);
    if (entry && TERMINAL.has(entry.status) && (entry.eventId === eventId || this.seen.has(dedupeKey))) { this.seen.add(dedupeKey); return false; }
    if (!entry) await this.ledger.upsert({ id, source: 'FileSignal', topicId, agentName: data.agentName || null, status: 'pending' });
    if (!this.running) return false;
    const updated = await this.ledger.markStatus(id, status, { topicId, agentName: data.agentName || entry?.agentName || null, payload: data.payload ?? data.summary ?? null, eventId, lastError: status === 'failed' ? (data.summary || null) : null });
    if (!updated || !this.running) return false;
    this.seen.add(dedupeKey);
    if (this.archive) { try { const dir = path.join(this.signalDir, 'processed'); await fsp.mkdir(dir, { recursive: true }); await fsp.rename(file, path.join(dir, name)); } catch { /* ignore */ } }
    const event = { eventId, source: 'FileSignal', delegationId: id, topicId, agentName: data.agentName || entry?.agentName || null, status, payload: data.payload ?? data.summary ?? null, timestamp: new Date().toISOString() };
    for (const handler of this.handlers) { if (!this.running) break; try { await handler(event); } catch { /* ignore */ } }
    return true;
  }
  async stop() {
    this.running = false;
    this.watcher?.close(); this.watcher = null;
    if (this.timer) clearInterval(this.timer); this.timer = null;
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear(); this.handlers.clear();
  }
}
module.exports = { FileSignalAdapter, TERMINAL };
