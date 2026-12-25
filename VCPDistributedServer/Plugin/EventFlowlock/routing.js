'use strict';

const { randomUUID } = require('node:crypto');
const { SmartRouter, finalizeTask } = require('./smartRouter');
const { TaskScheduler } = require('./taskScheduler');
const { key, unpack, terminal } = require('./ledger');

// Decisions operate on a detached task. The only durable authority is the binding + revision in SQLite.
class Routing {
  constructor(db, options) {
    this.db = db;
    this.options = options;
    this.mode = options.routingMode === 'rules' ? 'rules' : 'jev';
  }
  setRoutingMode(mode) {
    if (!['rules', 'jev'].includes(mode)) throw new TypeError('routingMode must be jev or rules');
    return this.mode = mode;
  }
  valid(job, data = unpack(job)) {
    const task = this.db.taskRow(job.task_id);
    const binding = this.db.one('SELECT entry_key FROM entries WHERE task_id=? AND bound=1', job.task_id);
    return binding?.entry_key === job.entry_key && task?.rev === data.rev && task.step_seq === data.step;
  }
  // Mirror TaskScheduler.cancel's local FIFO release; never send a second remote request.
  resumeQueue() {
    const db = this.db;
    if (!db.live) return;
    const scheduler = new TaskScheduler(this.options.taskSchedulerOptions);
    for (const task of db.active()) {
      if (!['RUNNING', 'QUEUED'].includes(task.status)) continue;
      task.targetFiles ||= [];
      task.rsi ||= {};
      scheduler.tasks.set(task.taskId, task);
      if (task.status === 'RUNNING') {
        scheduler.activeSeats.set(task.agent, (scheduler.activeSeats.get(task.agent) || 0) + 1);
      } else if (!task.paused && !db.one(`SELECT 1 FROM outbox WHERE task_id=? AND action IN ('route','dispatch')
        AND state NOT IN ('acked','cancelled')`, task.taskId)) {
        scheduler.queue.push(task.taskId);
      }
    }
    for (const task of scheduler.dispatch()) db.putTask(task);
  }
  // Must be called inside the same transaction that accepts the input.
  begin(task, kind, text, opts = {}, human) {
    const db = this.db;
    const taskId = task.taskId;
    const row = db.entry(task.delegationId);
    const reject = reason => ({ accepted: false, reason, taskId, stepSeq: task.stepSeq });
    if (terminal(task)) return reject('task_terminal_state');
    if (!row?.bound || row.task_id !== taskId || (human && task.topicKey !== human.scope)) return reject('delegation_mismatch');
    if (task.paused) return reject('task_paused');
    if (kind === 'receipt') {
      if (opts.delegationId !== task.delegationId) return reject('delegation_mismatch');
      if (opts.stepSeq <= task.stepSeq) return reject('duplicate_receipt');
      if (opts.stepSeq !== task.stepSeq + 1) return reject('out_of_order_receipt');
      if (task.receiptIds?.includes(opts.receiptId)) return reject('duplicate_receipt_id');
    }
    if (db.one(`SELECT 1 FROM outbox WHERE task_id=? AND action IN ('route','dispatch')
      AND state NOT IN ('cancelled','acked')`, taskId)) return reject('task_paused');
    const eventKey = kind === 'receipt' ? key('step', opts.stepSeq) : key(kind, human?.id || randomUUID());
    if (human && db.seen(human.scope).has(human.id)) return reject('duplicate_receipt');
    const seq = db.fact(key('task', taskId), kind, eventKey, { delegationId: task.delegationId, receiptId: opts.receiptId });
    if (!seq) return reject('duplicate_receipt');
    if (human) db.run('INSERT INTO human_seen VALUES(?,?)', human.scope, human.id);
    if (kind === 'human') { task.paused = true; db.putTask(task); }
    if (kind === 'receipt' && !unpack(row).routerHandled)
      db.put({ id: task.delegationId, routerHandled: true, routerHandledAt: Date.now(), status: row.status === 'pending' ? 'completed' : row.status });
    if (kind === 'accept') {
      const result = finalizeTask(task, opts.finalOutcome);
      db.putTask(task);
      this.resumeQueue();
      const log = { ...result, taskType: task.taskType || null, createdAt: task.createdAt, stepSeq: task.stepSeq,
        totalTurns: task.totalTurns, rejectRound: task.rejectRound || 0, routingMode: this.mode, eventType: 'closed',
        timestamp: new Date().toISOString(), finalOutcome: opts.finalOutcome, jevDecisionMs: null };
      return { result, effect: db.queue(seq, 'log', taskId, log, row.entry_key, taskId) };
    }
    const data = { text, kind, opts, mode: this.mode, rev: db.taskRow(taskId).rev, step: task.stepSeq };
    return { effect: db.queue(seq, 'route', taskId, data, row.entry_key, taskId) };
  }

  async submit(kind, taskId, text, opts = {}, human) {
    const db = this.db;
    const plan = await db.write(() => {
      if (!db.live && kind !== 'accept') return { accepted: false, reason: db.shadowMode ? 'shadow' : 'disabled' };
      let task;
      if (taskId) task = db.task(taskId);
      else if (opts.topicId) {
        const matches = db.active().filter(t => (t.topicId || t.context?.topicId) === opts.topicId);
        task = matches[0];
        if (matches.some(t => t.topicKey !== task.topicKey))
          return { wakeCoordinator: true, reason: 'ambiguous topic owner' };
      }
      if (kind === 'accept' && task?.status !== 'PENDING_FINAL_ACCEPTANCE') throw new Error('Task is not pending final acceptance');
      if (!task || (kind === 'reject' && task.status !== 'PENDING_FINAL_ACCEPTANCE'))
        return { wakeCoordinator: true, reason: 'no active task bound to topic' };
      return this.begin(task, kind, text, opts, human);
    });
    if (!plan.effect) return plan;
    const outcome = await this.run(plan.effect);
    return plan.result || outcome;
  }
  user(text, { topicId, at = Date.now() } = {}, human) {
    const reject = !topicId && this.mode === 'rules' && /^\[REJECT:\s*([^\]]+)\]/i.exec(text);
    return this.submit(reject ? 'reject' : 'human', human?.taskId || reject?.[1]?.trim(), text, { topicId, at }, human);
  }

  async decide(job, failure = null) {
    const data = unpack(job);
    const task = this.db.task(job.task_id);
    const scheduler = new TaskScheduler(this.options.taskSchedulerOptions);
    scheduler.tasks.set(task.taskId, task);
    scheduler.delegations.set(task.delegationId, task.taskId);
    const intents = [];
    const notify = (title, message, agent) => {
      const notice = { status: task.status, step: task.stepSeq, acceptance: task.status === 'PENDING_FINAL_ACCEPTANCE' && !task.consecutiveInvalidJevDecisions };
      intents.push({ action: 'notify', target: task.taskId, data: { title, message, notice } });
      const topicId = task.topicId || task.context?.topicId;
      if (!topicId) return;
      const coordinatorAgent = agent || task.context?.coordinatorAgent || null;
      const event = { delegationId: task.delegationId, topicId, agentName: coordinatorAgent, coordinatorAgent, senderName: task.context?.senderName };
      intents.push({ action: 'wake', target: topicId, data: { event, message: title + '\n' + message, notice } });
    };
    const router = new SmartRouter({
      scheduler, routingMode: data.mode, jev: this.options.jev, realitySensor: this.options.realitySensor,
      taskTimeoutMs: this.options.taskTimeoutMs,
      enqueue: async ({ agent }) => {
        if (data.mode !== 'rules' || this.options.dispatchAgent)
          intents.push({ action: 'dispatch', target: agent, data: { agent, mode: data.mode } });
        return { toAgent: agent };
      },
      blackbox: { append: record => intents.push({ action: 'log', target: task.taskId, data: { ...record, timestamp: new Date().toISOString() } }) },
      wakeCoordinator: n => notify('[EventFlowlock 熔断接管]', '任务 ' + n.taskId + ' 需人工接管：' + n.reason, n.coordinatorAgent),
      notifyInvalid: n => notify('[EventFlowlock 需要核对]', '任务 ' + n.taskId + ' 本次未形成有效决定，需统筹或人工介入。'),
      notifyAcceptance: n => task.status === 'CLOSED'
        ? notify('[EventFlowlock 审查通过]', '任务 ' + n.taskId + ' 已自动结案。交付已自动记录。请直接复核回执并向用户展示成果和验证依据，本轮不调用任何工具（包括 ListPending、Status、MarkDelivered、AcceptTask），不等待确认。后续修改另开任务。')
        : notify('[EventFlowlock 待最终验收]', '任务 ' + n.taskId + ' 已提交最终验收，请展示本次成果和验证依据，等待用户明确验收。')
    });
    let result;
    try {
      if (failure) result = await router._fuse(task, failure);
      else if (data.kind === 'receipt') result = await router.handleReceipt(task.taskId, data.text, data.opts);
      else result = await router.handleUserReply(data.text, {
        ...data.opts, workerReport: this.db.item(task.delegationId)?.payload
      });
    } catch {
      intents.length = 0;
      result = await router._fuse(task, 'routing_failed');
    }
    task.paused = false;
    return { task, intents, result };
  }
  commit(job, plan) {
    const { task, intents } = plan;
    const db = this.db;
    // A reviewed hop is no longer pending review. Only a confirmed wake
    // may advance an automatically closed task's entry to delivered.
    if (task.finalOutcome === 'review_passed' || intents.some(i => i.action === 'dispatch')) {
      const entry = db.entry(task.delegationId);
      if (['worker_completed', 'review_pending'].includes(entry.status))
        db.put({ id: task.delegationId, status: 'completed' });
    }
    db.putTask(task);
    if (terminal(task)) this.resumeQueue();
    const rev = db.taskRow(task.taskId).rev;
    const seq = db.fact(key('effect', job.effect_id), 'decision', 'done', { status: task.status, step: task.stepSeq });
    return intents.map(({ action, target, data }) => db.queue(seq, action, target,
      action === 'dispatch' ? { ...data, rev, step: task.stepSeq } : data, job.entry_key, task.taskId));
  }
  rebind(job, id) {
    const db = this.db;
    const task = db.task(job.task_id);
    const old = db.item(task.delegationId);
    if (db.entry(id) || db.hasTombstone(id)) throw new Error('Conflicting delegation ID');
    task.delegationId = id;
    task.agent = job.target;
    task.status = 'RUNNING';
    db.putTask(task);
    db.put({ id, source: 'AgentAssistant', taskId: task.taskId, topicId: old.topicId, ownerId: old.ownerId,
      ownerType: old.ownerType, workerAgent: job.target, agentName: old.agentName, coordinatorAgent: old.coordinatorAgent,
      senderName: old.senderName, requireDeliveryConfirm: old.requireDeliveryConfirm, timeoutMs: old.timeoutMs,
      maxRetries: old.maxRetries }, { bind: true });
    this.remote?.enroll(db.entry(id));
    db.run('DELETE FROM evidence WHERE delegation_id=?', id);
  }
}
module.exports = { Routing };
