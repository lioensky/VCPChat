'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const pending = new Map();

// Fast path reads just the tail. A replay after a lost ACK also checks older complete rows.
async function repairTail(file, effectId, replay) {
  // Append-only Windows handles cannot truncate a torn line.
  const handle = await fs.open(file, 'r+').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!handle) return false;
  try {
    const { size } = await handle.stat();
    if (!size) return false;
    let pos = size;
    let tail = Buffer.alloc(0);
    while (pos) {
      const chunk = Buffer.alloc(Math.min(pos, 4096));
      pos -= chunk.length;
      await handle.read(chunk, 0, chunk.length, pos);
      tail = Buffer.concat([chunk, tail]);
      if (tail.indexOf(10) < tail.length - 1 && tail.indexOf(10) >= 0) break;
    }
    const last = tail.lastIndexOf(10);
    if (last < tail.length - 1) {
      const rest = tail.subarray(last + 1).toString('utf8');
      let parsed;
      try { parsed = JSON.parse(rest); } catch { /* incomplete tail */ }
      if (parsed) {
        await handle.write('\n', size, 'utf8');
        if (parsed.effectId === effectId) return true;
      } else await handle.truncate(pos + last + 1);
    }
    const needle = JSON.stringify({ effectId }).slice(1, -1);
    if (tail.subarray(0, last + 1).includes(needle)) return true;
    if (replay && pos > 0) {
      const lines = require('node:readline').createInterface({ input: require('node:fs').createReadStream(file) });
      try {
        for await (const line of lines) if (line.includes(needle)) return true;
      } finally { lines.close(); lines.input.destroy(); }
    }
    return false;
  } finally { await handle.close(); }
}

class RsiBlackbox {
  constructor({ directory = path.join(__dirname, 'ledger') } = {}) { this.directory = directory; }
  async append(record = {}, { replay = false } = {}) {
    await fs.mkdir(this.directory, { recursive: true });
    const d = new Date(record.timestamp || Date.now());
    const day = Number.isNaN(d.getTime()) ? new Date().toISOString().slice(0, 10) : d.toISOString().slice(0, 10);
    const defaults = { taskId: null, taskType: null, createdAt: null, timestamp: new Date().toISOString(), stepSeq: 0, fromAgent: null, toAgent: null, eventType: 'unknown', stateTag: null, status: null, queueMs: 0, executionMs: 0, totalElapsedMs: 0, timedOut: false, retryCount: 0, rejectRound: 0, rejectReason: null, fused: false, fuseReason: null, totalTurns: 0, firstPassReview: null, userRejected: false, userRejectNote: null, finalOutcome: null, jevDecisionMs: null, routingMode: null, decisionSource: null, humanIntervention: null };
    const entry = { ...defaults, ...record };
    const file = path.join(this.directory, `blackbox-${day}.jsonl`);
    const previous = pending.get(file) || Promise.resolve();
    const write = previous.catch(() => {}).then(async() => {
      if (entry.effectId && await repairTail(file, entry.effectId, replay)) return entry;
      await fs.appendFile(file, JSON.stringify(entry) + '\n', { encoding: 'utf8', flag: 'a' });
      return entry;
    });
    pending.set(file, write);
    try { return await write; }
    finally { if (pending.get(file) === write) pending.delete(file); }
  }
}
module.exports = { RsiBlackbox };
