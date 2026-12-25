'use strict';

const { DirectoryWatch, readJson, stat, stamp } = require('../watch');
const { Coalescer, DeadlineClock } = require('../clock');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { normalizeStatus } = require('./agentAssistantAdapter');
const TERMINAL = new Set(['completed', 'failed', 'timeout', 'cancelled', 'interrupted', 'exhausted']);

class FileSignalAdapter {
  constructor({ ledger, clock, signalDir, pollIntervalMs = 1000, debounceMs = 80, archive = true } = {}) {
    if (!ledger || !signalDir) throw new TypeError('ledger and signalDir are required');
    Object.assign(this, { ledger, signalDir, archive });
    this.pollIntervalMs = Math.max(100, Number(pollIntervalMs) || 1000);
    this.debounceMs = Math.max(0, Number(debounceMs) || 0);
    this.handlers = new Set();
    this.files = new Coalescer();
    this.ownClock = !clock;
    this.clock = clock || new DeadlineClock(ledger);
    this.running = false;
    this.polling = false;
  }
  onEvent(fn) { if (typeof fn !== 'function') throw new TypeError('fn must be a function'); this.handlers.add(fn); return () => this.handlers.delete(fn); }
  async start() {
    if (this.running) return;
    this.running = true;
    await fsp.mkdir(this.signalDir, { recursive: true });
    if (!this.running) return;
    if (this.ownClock) this.clock.start(() => {});
    this.watcher = new DirectoryWatch(this.clock, this.signalDir, name => this._schedule(name), () => this._poll(), false, this.pollIntervalMs);
    this.watcher.open();
    await this._poll();
  }
  _schedule(filename, attempt = 0) {
    const name = path.basename(filename);
    if (name !== filename || name.endsWith('.tmp') || !name.toLowerCase().endsWith('.json')) return;
    const delay = attempt ? this.pollIntervalMs * 2 ** (attempt - 1) : this.debounceMs;
    this.clock.at('signal:' + name, Date.now() + delay, () => this.files.run(name, true, () => this._process(name, attempt)));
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
  async _process(name, attempt = 0) {
    if (!this.running || path.basename(name) !== name || !name.toLowerCase().endsWith('.json')) return false;
    const file = path.join(this.signalDir, name);
    if (!this.ledger.enabled) return false;
    const record = await readJson(file);
    if (!this.running) return false;
    if (record?.partial && attempt < 5) this._schedule(name, attempt + 1);
    const data = record?.value;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    const id = String(data.id || data.delegationId || '');
    const topicId = data.topicId && String(data.topicId);
    const status = normalizeStatus(data.status);
    if (!id || !topicId || !TERMINAL.has(status)) return false;
    const eventId = String(data.eventId || `${name}:${id}:${status}`);
    const entry = this.ledger.item(id);
    if (entry && (entry.source !== 'FileSignal' || entry.topicId !== topicId)) return false;
    const event = { eventId, source: 'FileSignal', delegationId: id, topicId, agentName: data.agentName || entry?.agentName || null,
      status, payload: data.payload ?? data.summary ?? null, lastError: status === 'failed' ? data.summary || null : null,
      timestamp: new Date().toISOString() };
    const archived = !entry && this.ledger.hasTombstone(id, eventId);
    if (entry?.eventId !== eventId && !archived)
      for (const handler of this.handlers) await handler(event);
    if (this.archive && this.running && this.ledger.live &&
        (this.ledger.item(id)?.eventId === eventId || archived)) {
      try {
        const dir = path.join(this.signalDir, 'processed');
        await fsp.mkdir(dir, { recursive: true });
        const current = await stat(file);
        if (current && stamp(current) === record.stamp) await fsp.rename(file, path.join(dir, name));
      } catch {
        this._schedule(name, 1);
      }
    }
    return true;
  }
  async stop() {
    this.running = false;
    this.watcher?.close();
    if (this.ownClock) this.clock.stop();
    await this.files.drain();
    this.handlers.clear();
  }
}
module.exports = { FileSignalAdapter, TERMINAL };
