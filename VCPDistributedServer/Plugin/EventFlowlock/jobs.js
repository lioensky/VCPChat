'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const runner = require('./jobRunner');
const { JobSignals } = require('./adapters/jobSignals');
const { profiles, target, artifacts, digest } = require('./jobProfiles');

const labels = { completed: '完成', failed: '失败', cancelled: '已取消', interrupted: '中断' };
const leaseMs = 30000;

class Jobs {
  constructor(db, clock, ops, config) {
    this.db = db;
    this.ops = ops;
    const base = path.dirname(db.filePath);
    this.config = config || path.join(base, 'jobs.profiles.json');
    this.root = path.join(base, 'jobs');
    this.signals = new JobSignals(db, clock, this.root, (...args) => this.accept(...args));
  }

  async capabilities() {
    try {
      const names = Object.keys(await profiles(this.config));
      return { profiles: names, direct: !!this.ops?.postResult, error: this.error };
    } catch (e) { return { profiles: [], error: e.message }; }
  }

  get(id) { return this.db.one('SELECT * FROM jobs WHERE job_id=?', id); }

  status(id) {
    const job = this.get(id);
    if (!job) throw Error('Unknown jobId');
    const state = job.problem === 'launch_unknown' && job.state === 'starting' ? job.problem : job.state;
    return { jobId: id, state, delivery: job.delivery, messageId: job.message_id, problem: job.problem };
  }

  async ready() {
    if (!this.opening) this.opening = (async () => {
      const installed = this.db.get('jobKeyVersion');
      await runner.prepare(this.root, installed);
      if (!installed) await this.db.write(() => this.db.set('jobKeyVersion', 1));
      await this.signals.start();
      this.error = null;
    })().catch(e => { this.opening = null; this.error = 'FileSignal unavailable: ' + (e.code || e.name); throw e; });
    return this.opening;
  }

  async recover(first) {
    const db = this.db;
    if (!db.live) return;
    if (first && db.one("SELECT 1 FROM outbox WHERE state IN ('sending','leased') AND action IN ('launch','deliver_direct','cancel') LIMIT 1")) await db.write(() => db.run(`UPDATE outbox SET due_ms=0
      WHERE action IN ('launch','deliver_direct','cancel') AND state IN ('sending','leased')`));
    if (!db.one('SELECT 1 FROM jobs WHERE event_mac IS NULL LIMIT 1')) return;
    try {
      await this.ready();
      for (const file of await fs.readdir(this.signals.signalDir))
        if (file.endsWith('.json')) await this.signals.files.run(file, true, () => this.signals._process(file, 0));
    } catch (e) { this.error = 'FileSignal recovery: ' + (e.code || e.name); }
  }

  async stop() {
    this.stopping = true;
    await this.opening?.catch(() => {});
    await this.signals.stop();
  }

  async start(args, context) {
    if (args.delivery && args.delivery !== 'direct') throw Error('P1 supports direct delivery');
    const name = args.profile;
    const config = await profiles(this.config);
    if (typeof name !== 'string' || !Object.hasOwn(config, name)) throw Error('No approved job profile');
    const profile = config[name];
    const address = target(profile, args, context);
    const input = typeof args.input === 'string' ? JSON.parse(args.input) : args.input ?? {};
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Expected JSON object input');
    if (!this.ops?.postResult) throw Error('Direct delivery unavailable');
    await this.ops.postResult({ ...address, validateOnly: true });
    await this.ready();
    const request = context.requestId || randomUUID();
    const fingerprint = digest([name, address, input]);
    const db = this.db;
    return db.write(() => {
      if (this.stopping || !db.live) throw Error('Not accepting jobs');
      const old = db.one('SELECT * FROM jobs WHERE request_id=?', request);
      if (old && old.fingerprint !== fingerprint) throw Error('Conflicting submission');
      const id = old?.job_id || 'job_' + randomUUID();
      if (!old) {
        const scope = address.scope;
        db.put({ id, source: 'SelfJob', topicId: scope.topicId, ownerType: scope.itemType, ownerId: scope.itemId });
        const entry = db.entry(id).entry_key;
        db.run(`INSERT INTO jobs(job_id,entry_key,run_id,request_id,fingerprint,profile,policy,target,state)
          VALUES(?,?,?,?,?,?,?,?,'queued')`, id, entry, randomUUID(), request, fingerprint, name, digest(profile), JSON.stringify(address));
        db.queue(db.fact(entry, 'job', 'start'), 'launch', id, { input }, entry);
      }
      return { jobId: id, state: old?.state || 'queued', delivery: 'direct', next: '已登记，结束本轮，无需查账。' };
    });
  }

  async inspect(id, reconcile) {
    if (reconcile === true || reconcile === 'true') await this.db.write(() => {
      if (!this.db.live) return;
      this.db.run(`UPDATE outbox SET state='ready',due_ms=? WHERE target=? AND state='unknown'
        AND (action='deliver_direct' OR (action='launch' AND EXISTS (
          SELECT 1 FROM jobs WHERE job_id=? AND state='queued')))`, Date.now(), id, id);
    });
    return this.status(id);
  }

  cancel(id) {
    const db = this.db;
    return db.write(() => {
      const job = this.get(id);
      if (!job || !db.live) throw Error('Job unavailable');
      if (job.state === 'queued') {
        db.cancelEffects(job);
        db.run("UPDATE outbox SET data_json='{}' WHERE entry_key=? AND action='launch'", job.entry_key);
        this.finish(job, { status: 'cancelled', summary: '启动前已撤销' }, 'local');
      } else if (!job.event_mac && job.state !== 'cancel_requested') {
        db.run("UPDATE jobs SET state='cancel_requested',next_due_ms=NULL WHERE job_id=?", id);
        db.queue(db.fact(job.entry_key, 'job', 'cancel'), 'cancel', id, {}, job.entry_key);
      }
      return this.status(id);
    });
  }

  expire(now) {
    const db = this.db;
    if (!db.live || !db.one('SELECT 1 FROM jobs WHERE next_due_ms<=?', now)) return;
    return db.write(() => db.run("UPDATE jobs SET next_due_ms=NULL,problem='deadline_elapsed' WHERE next_due_ms<=?", now));
  }

  accept(job, event, mac) {
    if (event?.v !== 2 || event.jobId !== job.job_id || event.runId !== job.run_id ||
        event.eventId !== job.run_id || event.generation !== 1 || !Object.hasOwn(labels, event.status) ||
        typeof event.summary !== 'string') return false;
    return this.db.write(() => {
      if (!this.db.live || this.stopping) return false;
      return this.finish(job, event, mac);
    });
  }

  finish(job, event, mac) {
    const db = this.db;
    const { job_id: id, entry_key: entry } = job;
    const text = job.profile + ' · ' + labels[event.status] + '\n' + event.summary;
    const updated = db.run(`UPDATE jobs SET state=?,delivery='preparing',event_mac=?,result_json=?,
      next_due_ms=NULL,problem=NULL WHERE job_id=? AND event_mac IS NULL`,
      event.status, mac, JSON.stringify({ text }), id);
    if (!updated) return this.get(id).event_mac === mac;
    db.put({ id, status: event.status });
    db.run("UPDATE outbox SET state='acked',due_ms=NULL,lease_token=NULL,data_json='{}' WHERE entry_key=? AND action='launch' AND state IN ('sending','unknown')", entry);
    db.queue(db.fact(entry, 'job', 'terminal', { status: event.status }), 'deliver_direct', id, {}, entry);
    return true;
  }

  async launch(effect, job, profile, defer) {
    const { db, root } = this;
    const id = job.job_id;
    await this.ready();
    await this.ops.postResult({ ...JSON.parse(job.target), validateOnly: true });
    const key = (await this.signals.key(job)).toString('hex');
    const canStart = await db.write(() => {
      if (!db.live || this.stopping || this.get(id).event_mac) return false;
      if (profile.concurrency && db.one(`SELECT count(*) n FROM jobs WHERE profile=? AND job_id<>?
        AND event_mac IS NULL AND state<>'queued'`, job.profile, id).n >= profile.concurrency) return false;
      return db.run("UPDATE jobs SET state='starting' WHERE job_id=? AND state='queued'", id);
    });
    if (!canStart) {
      const current = this.get(id);
      if (current.event_mac) return db.write(() => db.ack(effect));
      return current.state === 'queued' ? defer('waiting_slot') : defer('launch_unknown', 0);
    }
    await runner.launch({ root, runId: job.run_id, jobId: id, key, profile, input: JSON.parse(effect.data_json).input });
    return db.write(() => {
      if (!db.ack(effect)) return;
      db.run("UPDATE outbox SET data_json='{}' WHERE effect_id=?", effect.effect_id);
      db.run(`UPDATE jobs SET state='running',problem=NULL,next_due_ms=? WHERE job_id=? AND state='starting'`,
        profile.timeoutMs ? Date.now() + profile.timeoutMs : null, id);
    });
  }

  async deliver(effect, job, profile, defer) {
    const db = this.db;
    const id = job.job_id;
    const result = JSON.parse(job.result_json);
    const verifyOnly = job.delivery === 'posting';
    let attachments;
    try { attachments = await artifacts(this.root, job, profile); }
    catch { return defer('artifact_pending', effect.attempt_id >= (profile.artifactRetries ?? 5) ? 0 : undefined); }
    if (result.attachments && JSON.stringify(result.attachments) !== JSON.stringify(attachments))
      return defer('artifact_changed', 0);
    if (!verifyOnly) {
      result.attachments = attachments;
      await db.write(() => db.run("UPDATE jobs SET result_json=?,delivery='posting' WHERE job_id=?", JSON.stringify(result), id));
    }
    if (!db.live || this.stopping) return defer('paused', undefined, !verifyOnly);
    let posted;
    try {
      posted = await this.ops.postResult({ ...JSON.parse(job.target), ...result, receiptId: effect.effect_id, verifyOnly });
    } catch (error) {
      // Busy is a definitive refusal before mutation. All ambiguous exits require a read-only check.
      if (error.code === 'TOPIC_BUSY') return defer('topic_busy', undefined, !verifyOnly);
      throw error;
    }
    if (posted.state !== 'posted') return defer(posted.state, 0);
    if (posted.unreadState === 'pending') return defer('unread_pending');
    return db.write(() => {
      if (!db.ack(effect)) return;
      db.run("UPDATE jobs SET delivery='posted',result_json=NULL,message_id=?,problem=NULL WHERE job_id=?", posted.messageId, id);
      if (job.state === 'completed') db.put({ id, status: 'delivered' });
    });
  }

  // A reclaimed send never means "run the program again".
  async execute(row) {
    const db = this.db;
    const effect = await db.write(() => {
      if (this.stopping || !db.live) return;
      const now = Date.now();
      if (row.state === 'sending' && (row.due_ms > now || !db.release(row, 'ready', now))) return;
      const lease = db.claim(row.effect_id, now, leaseMs);
      return lease && db.sending(lease, now, leaseMs);
    });
    if (!effect) return;
    const job = this.get(effect.target);
    const defer = (reason, delay = Math.min(60000, 500 * 2 ** Math.min(effect.attempt_id, 7)), refused = false) =>
      db.write(() => {
        if (!db.release(effect, delay ? 'ready' : 'unknown', delay ? Date.now() + delay : null)) return;
        db.run(`UPDATE jobs SET problem=?,delivery=CASE WHEN ? THEN 'preparing' ELSE delivery END
          WHERE job_id=?`, reason, Number(refused), job.job_id);
      });
    try {
      if (effect.action === 'cancel') {
        if (!job.event_mac) {
          const dir = path.join(this.root, job.run_id);
          await fs.mkdir(dir, { recursive: true });
          await fs.writeFile(path.join(dir, 'cancel'), '');
        }
        return db.write(() => db.ack(effect));
      }
      if (effect.action === 'launch' && job.event_mac) return db.write(() => db.ack(effect));
      let profile;
      try { profile = (await profiles(this.config))[job.profile]; }
      catch { return defer('profile_invalid', 0); }
      if (!profile || digest(profile) !== job.policy) return defer('profile_changed', 0);
      return effect.action === 'launch'
        ? await this.launch(effect, job, profile, defer)
        : await this.deliver(effect, job, profile, defer);
    } catch (error) {
      if (effect.action === 'launch' && this.get(job.job_id).state !== 'queued') return defer('launch_unknown', 0);
      return defer(error.code || 'unavailable');
    }
  }
}

module.exports = { Jobs };
