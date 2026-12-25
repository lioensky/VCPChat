'use strict';

const path = require('node:path');
const { key, terminal } = require('./ledger');

async function readLegacy(store) {
  async function read(file) {
    try { return JSON.parse(await store.fs.readFile(file, 'utf8')); }
    catch (err) {
      if (err.code === 'ENOENT') return undefined;
      if (err instanceof SyntaxError) return null;
      throw err;
    }
  }
  const archive = await read(path.join(path.dirname(store.filePath), 'ledger.archive.json'));
  if (archive !== undefined && !Array.isArray(archive)) throw new Error('Invalid legacy archive');
  const original = await read(store.filePath);
  let data = original;
  if (!Array.isArray(data?.entries)) {
    data = await read(store.bakPath);
    if (!Array.isArray(data?.entries)) {
      if (original === undefined && data === undefined)
        return archive?.length ? { data: { entries: [] }, archive } : null;
      throw new Error('No valid legacy ledger or backup. Original files retained for recovery.');
    }
    store.lastRecovery = { type: original === undefined ? 'bak_restored' : 'corrupt_rebuilt', recoveredAt: new Date().toISOString() };
  }
  return { data, archive: archive || [] };
}

// Called inside the same transaction as schema creation and the user_version marker.
function migrate(db, legacy) {
  if (!legacy) return;
  const { data, archive } = legacy;
  db.set('enabled', data.enabled !== false);
  db.set('shadowMode', data.shadowMode === true);
  const state = data.taskState || {};
  const review = [];
  const { entries, projects, taskState, topicCursors, humanCursors, tombstones, enabled, shadowMode, ...extra } = data;
  db.set('legacyExtensions', extra);
  db.set('migration', { source: db.filePath, target: db.dbPath, entries: entries.length, archive: archive.length,
    legacyTopics: Object.keys(topicCursors || {}).length });
  const tasks = new Map((state.tasks || []).map(t => [t.taskId, t]));
  const mapped = new Map(state.delegations || []);
  if (tasks.size !== (state.tasks || []).length || mapped.size !== (state.delegations || []).length)
    throw new Error('Duplicate task or delegation ID in migration');
  for (const [delegation, taskId] of mapped) {
    const task = tasks.get(taskId);
    if (!task || (!terminal(task) && delegation !== task.delegationId)) throw new Error('Conflicting legacy delegation');
  }
  db.set('sequence', state.sequence || tasks.size);
  db.set('voided', state.voidedTaskIds || []);
  for (const task of tasks.values()) {
    if (!terminal(task) && mapped.has(task.delegationId) && mapped.get(task.delegationId) !== task.taskId)
      throw new Error('Contradictory legacy task binding: ' + task.taskId);
    if (task.status === 'RUNNING') task.status = 'QUEUED';
    db.putTask(task);
  }
  for (const [id, meta] of Object.entries(data.projects || {})) db.saveProject(id, meta);
  for (const old of data.entries) {
    const id = old.id;
    if (db.entry(id)) throw new Error('Duplicate external ID in migration');
    if (old.taskId && mapped.has(id) && mapped.get(id) !== old.taskId) throw new Error('Conflicting task ID in migration');
    const taskId = old.taskId || mapped.get(id);
    const task = tasks.get(taskId);
    if (taskId && !task) throw new Error('Legacy entry references missing task: ' + id);
    const bind = !!task && !terminal(task) && task.delegationId === id;
    if (bind && !mapped.has(id)) review.push({ id, reason: 'unmapped' });
    if (old.routerHandled && bind && !terminal(task) && !task.stepSeq) review.push({ id, reason: 'routing_incomplete' });
    db.put({ ...old, source: old.source || 'AgentAssistant', taskId }, { bind });
    if (old.projectId && !db.project(old.projectId)) db.saveProject(old.projectId, { topicId: old.topicId, agentName: old.agentName });
    const entry = db.entry(id);
    const prior = Object.values(old.dispatchRecords || {});
    let exhaustedNotified = prior.some(r => r.userNotified);
    let exhaustedPosted = prior.some(r => r.forumPosted);
    for (const [eventId, record] of Object.entries(old.dispatchRecords || {})) {
      const seq = db.fact(entry.entry_key, 'legacy', key('legacy', eventId));
      if (record.confirmed || !record.event || ['delivered', 'cancelled'].includes(old.status)) continue;
      const event = { ...record.event, eventId: record.event.eventId || eventId };
      const target = old.topicId || event.topicId;
      if (!target || old.routerHandled || (taskId && !bind)) {
        review.push({ id, reason: 'unconfirmed_legacy' });
        continue;
      }
      const charged = !!record.retryCharged || (record.retryBaseline != null && old.retryCount > record.retryBaseline);
      const uncertain = record.lease || old.takeoverInFlight || old.takeoverTopicId;
      const failure = ['failed', 'timeout', 'interrupted'].includes(event.status);
      if (!uncertain && failure) {
        const current = db.item(id);
        const retryCount = (current.retryCount || 0) + Number(!charged && current.status !== 'exhausted');
        const exhausted = current.status === 'exhausted' || retryCount >= (Number(current.maxRetries) || 2);
        if (!charged || exhausted) db.put({ id, retryCount, status: exhausted ? 'exhausted' : current.status });
        if (exhausted) {
          const alert = { title: '[已熔断] ' + id.slice(0, 60), delegationId: id, topicId: target, message: '委托重派达到上限，请人工核对现场。' };
          if (!exhaustedNotified) db.queue(seq, 'notify', id, alert, entry.entry_key);
          if (!exhaustedPosted) db.queue(seq, 'forum', id, { ...alert, content: alert.message }, entry.entry_key);
          exhaustedNotified = exhaustedPosted = true;
          continue;
        }
      }
      const effect = db.queue(seq, 'wake', target, { event, charged: charged || failure, legacy: true }, entry.entry_key, taskId);
      if (uncertain || old.status === 'exhausted') {
        db.run("UPDATE outbox SET state='unknown',attempt_id=1,due_ms=NULL WHERE effect_id=?", effect);
        review.push({ id, reason: 'unconfirmed_send' });
      } else review.push({ id, reason: 'legacy_backoff_not_persisted' });
    }
  }
  for (const task of tasks.values()) {
    if (!terminal(task) && !db.one('SELECT 1 FROM entries WHERE task_id=? AND bound=1', task.taskId))
      throw new Error('Missing active legacy delegation: ' + task.taskId);
  }
  for (const item of [...archive, ...Object.entries(data.tombstones || {}).map(([id, t]) => ({ ...t, id }))]) {
    if (item.id) db.run('INSERT OR REPLACE INTO tombstones VALUES(?,?,?,?,?)', item.id, 0, item.status || 'completed',
      item.eventId || null, Date.parse(item.archivedAt || item.updatedAt) || Date.now());
  }
  // Only the resolved owner of a live task may consume these old, unscoped keys.
  for (const task of tasks.values()) {
    if (terminal(task)) continue;
    const topic = task.topicId || task.context?.topicId;
    const cursor = data.humanCursors?.[topic];
    if (cursor?.baselineDone) db.set(key('legacy-human', topic), cursor.seenIds || []);
    else if (topic) review.push({ id: task.taskId, reason: 'unresolved_human_baseline' });
  }
  db.set('migrationReview', review);
}
module.exports = { readLegacy, migrate };
