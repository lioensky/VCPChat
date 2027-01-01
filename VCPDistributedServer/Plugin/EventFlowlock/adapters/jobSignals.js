'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { FileSignalAdapter } = require('./fileSignalAdapter');

// Keep v2 separate: a legacy signal can specify a topic, a job receipt never can.
class JobSignals extends FileSignalAdapter {
  constructor(ledger, clock, root, accept) {
    super({ ledger, clock, signalDir: path.join(root, 'inbox') });
    this.root = root;
    this.accept = accept;
  }

  async key(job) {
    const master = await fs.readFile(path.join(this.root, 'master'));
    if (master.length !== 32) throw new Error('Invalid job key');
    const info = JSON.stringify(['file', job.job_id, 1, job.run_id]);
    return Buffer.from(crypto.hkdfSync('sha256', master, 'EventFlowlock/v2', info, 32));
  }

  async openEnvelope(file) {
    const before = await fs.lstat(file);
    if (!before.isFile() || before.size > 65536) return;
    const handle = await fs.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const actual = await handle.stat();
      if (actual.ino !== before.ino || actual.size !== before.size) throw Error('Signal replaced');
      return JSON.parse(await handle.readFile('utf8'));
    } finally { await handle.close(); }
  }

  async verify(envelope) {
    const { jobId, body, mac } = envelope || {};
    if (typeof jobId !== 'string' || typeof body !== 'string' ||
        typeof mac !== 'string' || !/^[a-f0-9]{64}$/.test(mac)) return false;
    const job = this.ledger.one('SELECT * FROM jobs WHERE job_id=?', jobId);
    if (!job) return false;
    const expected = crypto.createHmac('sha256', await this.key(job)).update(body).digest();
    if (!crypto.timingSafeEqual(expected, Buffer.from(mac, 'hex'))) return false;
    return this.running && this.ledger.live && this.accept(job, JSON.parse(body), mac);
  }

  async _process(name, attempt) {
    if (!this.running || !this.ledger.live || name !== path.basename(name)) return;
    const file = path.join(this.signalDir, name);
    let bucket = 'quarantine';
    try {
      if (await this.verify(await this.openEnvelope(file))) bucket = 'processed';
    } catch (error) {
      if (error.code === 'ENOENT' && error.path === file) return;
      if (!(error instanceof SyntaxError) || attempt < 4) return this.retry(name, attempt, error);
    }
    if (!this.running || !this.ledger.live) return;
    const dir = path.join(this.root, bucket);
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.rename(file, path.join(dir, bucket === 'processed' ? name : crypto.randomUUID()));
    } catch (error) {
      if (error.code !== 'ENOENT') this.retry(name, attempt, error);
    }
  }

  retry(name, attempt, error) {
    if (attempt < 5) this._schedule(name, attempt + 1);
    else this.clock.onError(error); // keep the original for recovery
  }
}
module.exports = { JobSignals };
