'use strict';

// IDs visible to v3 callers keep one head. Only the current hop owns the task binding.
const schema = `
CREATE TABLE tasks (
  task_id TEXT PRIMARY KEY NOT NULL,
  status TEXT NOT NULL CHECK(status IN
    ('QUEUED','RUNNING','PENDING_FINAL_ACCEPTANCE','FUSED','CLOSED')),
  step_seq INTEGER NOT NULL DEFAULT 0 CHECK(step_seq >= 0),
  rev INTEGER NOT NULL DEFAULT 0,
  paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
  created_ms INTEGER NOT NULL, queue_order INTEGER NOT NULL,
  topic_key TEXT, baseline_count INTEGER, baseline_ts_ms INTEGER, anchors_json TEXT,
  data_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE entries (
  entry_key TEXT PRIMARY KEY NOT NULL,
  source TEXT NOT NULL, external_id TEXT NOT NULL, generation INTEGER NOT NULL,
  task_id TEXT REFERENCES tasks(task_id), project_id TEXT,
  owner_type TEXT, owner_id TEXT, topic_id TEXT,
  is_head INTEGER NOT NULL CHECK(is_head IN (0,1)),
  bound INTEGER NOT NULL CHECK(bound IN (0,1)),
  status TEXT NOT NULL CHECK(status IN
    ('pending','worker_completed','review_pending','completed','delivered',
     'failed','timeout','cancelled','interrupted','exhausted','deferred_expired')),
  rev INTEGER NOT NULL DEFAULT 0,
  created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, timeout_at_ms INTEGER,
  data_json TEXT NOT NULL DEFAULT '{}',
  CHECK(bound = 0 OR (task_id IS NOT NULL AND is_head = 1)),
  UNIQUE(external_id,generation)
);
CREATE UNIQUE INDEX one_head ON entries(external_id) WHERE is_head=1;
CREATE UNIQUE INDEX one_binding ON entries(task_id) WHERE bound=1;
CREATE INDEX topic_tasks ON entries(owner_type,owner_id,topic_id) WHERE bound=1;
CREATE INDEX pending_by_source ON entries(source,project_id) WHERE status='pending' AND is_head=1;

CREATE INDEX due_entry ON entries(timeout_at_ms)
  WHERE status='pending' AND is_head=1 AND timeout_at_ms IS NOT NULL;

CREATE TABLE events (
  seq INTEGER PRIMARY KEY,
  scope_key TEXT NOT NULL CHECK(length(scope_key)>0),
  kind TEXT NOT NULL, event_key TEXT NOT NULL CHECK(length(event_key)>0),
  at_ms INTEGER NOT NULL, data_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE(scope_key,event_key)
);
CREATE TABLE outbox (
  effect_id TEXT PRIMARY KEY NOT NULL, entry_key TEXT, task_id TEXT,
  event_seq INTEGER NOT NULL REFERENCES events(seq),
  action TEXT NOT NULL, target TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN
    ('ready','leased','sending','reconcile','unknown','acked','cancelled')),
  due_ms INTEGER, lease_token TEXT,
  attempt_id INTEGER NOT NULL DEFAULT 0 CHECK(typeof(attempt_id)='integer' AND attempt_id>=0),
  data_json TEXT NOT NULL DEFAULT '{}',
  CHECK ((state IN ('ready','leased','sending','reconcile')) = (due_ms IS NOT NULL)),
  CHECK ((state IN ('leased','sending')) = (lease_token IS NOT NULL)),
  CHECK (state NOT IN ('sending','reconcile','unknown','acked') OR attempt_id>0),
  UNIQUE(event_seq,action,target)
);
CREATE INDEX due_work ON outbox(due_ms) WHERE due_ms IS NOT NULL;
CREATE TABLE projects (
  project_id TEXT PRIMARY KEY NOT NULL, rev INTEGER NOT NULL DEFAULT 0,
  grace_due_ms INTEGER, data_json TEXT NOT NULL
);
CREATE INDEX due_project ON projects(grace_due_ms) WHERE grace_due_ms IS NOT NULL;
CREATE TABLE tombstones (
  external_id TEXT NOT NULL, generation INTEGER NOT NULL,
  status TEXT NOT NULL, event_id TEXT, archived_ms INTEGER NOT NULL,
  PRIMARY KEY(external_id,generation)
);
CREATE TABLE settings (key TEXT PRIMARY KEY NOT NULL, value_json TEXT NOT NULL);
CREATE TABLE topic_marks (
  topic_key TEXT PRIMARY KEY NOT NULL, stamp TEXT NOT NULL,
  initialized_ms INTEGER NOT NULL, user_base_json TEXT
);
CREATE TABLE evidence (
  delegation_id TEXT NOT NULL, evidence_key TEXT NOT NULL, kind TEXT NOT NULL,
  topic_key TEXT, data_json TEXT NOT NULL,
  PRIMARY KEY(delegation_id,evidence_key)
);
CREATE INDEX evidence_by_topic ON evidence(topic_key) WHERE topic_key IS NOT NULL;
CREATE TABLE human_seen (
  topic_key TEXT NOT NULL, message_key TEXT NOT NULL,
  PRIMARY KEY(topic_key,message_key)
);
CREATE INDEX outbox_by_entry ON outbox(entry_key, state);
CREATE INDEX outbox_by_task ON outbox(task_id, state);
CREATE INDEX active_by_topic ON tasks(topic_key,queue_order) WHERE status NOT IN ('CLOSED','FUSED');
CREATE TABLE runtimes(pid INTEGER PRIMARY KEY);
`;

const jobs = `
CREATE TABLE IF NOT EXISTS jobs (
  job_id TEXT PRIMARY KEY NOT NULL, entry_key TEXT UNIQUE NOT NULL,
  run_id TEXT UNIQUE NOT NULL, request_id TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL,
  profile TEXT NOT NULL, policy TEXT NOT NULL, target TEXT NOT NULL,
  state TEXT NOT NULL, delivery TEXT NOT NULL DEFAULT 'waiting', next_due_ms INTEGER,
  event_mac TEXT, result_json TEXT, message_id TEXT, problem TEXT
);
CREATE INDEX IF NOT EXISTS due_job ON jobs(next_due_ms) WHERE next_due_ms IS NOT NULL;
CREATE INDEX IF NOT EXISTS active_job ON jobs(profile) WHERE event_mac IS NULL;
`;

const earliest = `SELECT MIN(t) AS next_ms FROM (
  SELECT MIN(timeout_at_ms) AS t FROM entries
   WHERE is_head=1 AND status='pending' AND timeout_at_ms IS NOT NULL
  UNION ALL SELECT MIN(grace_due_ms) FROM projects WHERE grace_due_ms IS NOT NULL
  UNION ALL SELECT MIN(next_due_ms) FROM jobs WHERE next_due_ms IS NOT NULL
  UNION ALL SELECT MIN(due_ms) FROM outbox WHERE due_ms IS NOT NULL
);`;

const acknowledge = `UPDATE outbox SET state='acked', lease_token=NULL, due_ms=NULL
WHERE effect_id=@effect
  AND ((state='sending' AND attempt_id=@attempt AND lease_token=@lease AND due_ms>@now)
       OR (state IN ('reconcile','unknown') AND @verified=1));`;

module.exports = { schema, jobs, earliest, acknowledge };
