'use strict';
const { TASK_STATUSES } = require('./taskScheduler');
const { RsiBlackbox } = require('./rsiBlackbox');
const { RealitySensor } = require('./realitySensor');
const { decide: decideJev, resolveSeats, splitReport } = require('./jevRouter');

const TAG = null;
const USER_REJECT = null;
const DEFAULT_MAX_REVIEW_FILES = 10;
const DEFAULT_MAX_REVIEW_DIFF_LINES = 1500;
const IGNORED_REVIEW_BASENAMES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
  'bun.lock',
  'cargo.lock',
  'poetry.lock',
  'pipfile.lock',
  'composer.lock',
  'gemfile.lock'
]);
const IGNORED_REVIEW_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|svg|ico|bmp|avif|tiff?|mp4|webm|mov|mp3|wav|ogg|woff2?|ttf|eot|otf|pdf|log|out|map|min\.js|min\.css)$/i;
const IGNORED_REVIEW_DIR_SEGMENTS = /(?:^|\/)(?:logs|__snapshots__|coverage)(?:\/|$)/i;

function isIgnoredReviewFile(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
  if (!normalized) return true;
  const base = normalized.split('/').pop().toLowerCase();
  if (IGNORED_REVIEW_BASENAMES.has(base)) return true;
  if (IGNORED_REVIEW_EXTENSIONS.test(base)) return true;
  if (IGNORED_REVIEW_DIR_SEGMENTS.test(normalized)) return true;
  return false;
}

function checkReviewPayloadLimit(snapshot, { maxFiles = DEFAULT_MAX_REVIEW_FILES, maxLines = DEFAULT_MAX_REVIEW_DIFF_LINES } = {}) {
  const git = snapshot?.git;
  if (!git || git.available === false) return { exceeded: false, files: 0, lines: 0, ignoredFiles: 0 };

  const rawChanged = Array.isArray(git.changedFiles) ? git.changedFiles : [];
  const rawDiffFiles = Array.isArray(git.diff?.files) ? git.diff.files : [];

  const coreChanged = rawChanged.filter(f => !isIgnoredReviewFile(f));
  const coreDiffFiles = rawDiffFiles.filter(item => item && !isIgnoredReviewFile(item.file || item.path || ''));
  const ignoredCount = (rawChanged.length - coreChanged.length) || (rawDiffFiles.length - coreDiffFiles.length);

  const effectiveFiles = Math.max(coreChanged.length, coreDiffFiles.length);
  let effectiveLines = 0;
  if (rawDiffFiles.length > 0) {
    for (const item of coreDiffFiles) {
      effectiveLines += (Number(item.insertions) || 0) + (Number(item.deletions) || 0);
    }
  } else if (git.totalChangedLines != null) {
    effectiveLines = Number(git.totalChangedLines) || 0;
  } else if (git.diff) {
    effectiveLines = (Number(git.diff.insertions) || 0) + (Number(git.diff.deletions) || 0);
  }

  const exceeded = (maxFiles > 0 && effectiveFiles > maxFiles) || (maxLines > 0 && effectiveLines > maxLines);
  return {
    exceeded,
    files: effectiveFiles,
    lines: effectiveLines,
    ignoredFiles: ignoredCount,
    reason: exceeded
      ? `review_payload_exceeded (coreFiles=${effectiveFiles}/${maxFiles}, coreLines=${effectiveLines}/${maxLines}, ignored=${ignoredCount})`
      : null
  };
}

function finalizeTask(task, finalOutcome) {
  if (!task || task.status !== TASK_STATUSES.PENDING_FINAL_ACCEPTANCE) throw new Error('Task is not pending final acceptance');
  task.status = TASK_STATUSES.CLOSED;
  task.finalOutcome = finalOutcome;
  task.stepSeq++;
  return { status: task.status, taskId: task.taskId };
}

class SmartRouter {
  constructor({
    scheduler,
    enqueue,
    wakeCoordinator = async () => {},
    notifyInvalid = async () => {},
    notifyAcceptance = async () => {},
    blackbox = new RsiBlackbox(),
    maxRounds = 5,
    maxRejectRounds = 3,
    maxReceiptHistory = 500,
    maxReviewFiles = DEFAULT_MAX_REVIEW_FILES,
    maxReviewDiffLines = DEFAULT_MAX_REVIEW_DIFF_LINES,
    routingMode = 'jev',
    jev = decideJev,
    realitySensor = new RealitySensor(),
    taskTimeoutMs = 0,
    coordinatorAgent = 'Nova'
  } = {}) {
    if (!scheduler) throw new TypeError('scheduler required');
    if (!Number.isSafeInteger(maxReceiptHistory) || maxReceiptHistory < 1) throw new TypeError('maxReceiptHistory must be a positive safe integer');
    Object.assign(this, {
      scheduler,
      enqueue,
      wakeCoordinator,
      notifyInvalid,
      notifyAcceptance,
      blackbox,
      maxRounds,
      maxRejectRounds,
      maxReceiptHistory,
      maxReviewFiles,
      maxReviewDiffLines,
      routingMode: routingMode === 'rules' ? 'rules' : 'jev',
      jev,
      realitySensor,
      taskTimeoutMs,
      coordinatorAgent
    });
  }

  async _log(task, eventType, fields = {}) {
    return this.blackbox.append({
      taskId: task.taskId,
      taskType: task.taskType || null,
      createdAt: task.createdAt,
      stepSeq: task.stepSeq,
      totalTurns: task.totalTurns,
      rejectRound: task.rejectRound || 0,
      status: task.status,
      routingMode: this.routingMode,
      ...fields,
      eventType
    });
  }

  async _fuse(task, reason, fields = {}) {
    task.status = TASK_STATUSES.FUSED;
    task.fused = true;
    task.fuseReason = String(reason || 'routing failure');
    this.scheduler.cancel(task.taskId, TASK_STATUSES.FUSED);
    task.stepSeq = (Number(task.stepSeq) || 0) + 1;
    task.totalTurns = (Number(task.totalTurns) || 0) + 1;
    await this._log(task, 'fused', { decisionSource: 'guard', ...fields, stateTag: 'FUSE', fused: true,
      reasonCode: task.fuseReason, fuseReason: task.fuseReason, toAgent: task.context?.coordinatorAgent || task.coordinatorAgent || this.coordinatorAgent });
    await this.scheduler.persist?.();
    await this.wakeCoordinator({
      taskId: task.taskId,
      reason: task.fuseReason,
      coordinatorAgent: task.context?.coordinatorAgent || task.coordinatorAgent || this.coordinatorAgent,
      task
    });
    return { status: task.status, wakeCoordinator: true, taskId: task.taskId };
  }

  async _dispatch(task, target, fromAgent, text, reasonCode, logFields = {}) {
    if (!target) return this._fuse(task, 'unmapped seat', { ...logFields, decisionSource: 'guard' });
    task.agent = target;
    task.status = TASK_STATUSES.QUEUED;
    task.context.history ||= [];
    const entry = { fromAgent, reasonCode, artifact: String(text) };
    if (logFields.userRejectNote) entry.note = logFields.userRejectNote;
    task.context.history.push(entry);
    if (this.enqueue) {
      try {
        const dispatched = await this.enqueue({ task, agent: target, context: task.context });
        if (dispatched?.toAgent) target = dispatched.toAgent;
      } catch (err) { return this._fuse(task, `dispatch_failed: ${err?.message || String(err)}`, logFields); }
    }
    else {
      this.scheduler.queue.push(task.taskId);
      this.scheduler._sort?.();
    }
    const eventType = logFields.eventType || 'transition';
    const restFields = { ...logFields };
    delete restFields.eventType;
    await this._log(task, eventType, { fromAgent, toAgent: target, status: task.status, reasonCode, ...restFields });
    return { status: task.status, taskId: task.taskId, toAgent: target };
  }

  _decideByRules(task, text, snapshot, options = {}) {
    const raw = String(text || '');
    const fuseMatch = /\[FUSE:\s*([^\]]+)\]/i.exec(raw);
    if (fuseMatch) {
      const [, fuseReason] = fuseMatch;
      return { valid: true, jevDecisionMs: null, stateTag: 'FUSE', decision: { action: 'fuse_escalate_coordinator', targetSeat: 'NONE', reasonCode: (fuseReason || '').trim() || 'fuse_requested' } };
    }
    if (/\bCANNOT_REVIEW\b/i.test(raw)) {
      return { valid: true, jevDecisionMs: null, stateTag: 'FUSE', decision: { action: 'fuse_escalate_coordinator', targetSeat: 'NONE', reasonCode: 'review_incomplete_or_oversized' } };
    }
    const rejectMatch = /\[REJECT:\s*([^|\]]+)(?:\|\s*([^\]]+))?\]/i.exec(raw);
    if (rejectMatch) {
      const [, rejectTargetRaw, rejectReasonRaw] = rejectMatch;
      const rejectTarget = (rejectTargetRaw || '').trim();
      const rejectReason = (rejectReasonRaw || '').trim() || 'rejected';
      return {
        valid: true,
        jevDecisionMs: null,
        stateTag: 'REJECT',
        rejectTarget,
        rejectReason,
        decision: { action: 'return_to_worker', targetSeat: rejectTarget, reasonCode: 'tests_failed_return' }
      };
    }
    if (/\[PASS\]/i.test(raw)) {
      return { valid: true, jevDecisionMs: null, stateTag: 'PASS', decision: { action: 'complete_notify_human', targetSeat: 'NONE', reasonCode: 'review_passed_complete' } };
    }
    const nextMatch = /\[NEXT:\s*([^\]]+)\]/i.exec(raw);
    if (nextMatch) {
      const [, nextRaw] = nextMatch;
      return { valid: true, jevDecisionMs: null, stateTag: 'NEXT', decision: { action: 'dispatch_next_seat', targetSeat: (nextRaw || '').trim().split(/\s+/)[0], reasonCode: 'ready_for_review' } };
    }

    const hasPhysicalEvidence = Boolean(options.realitySnapshot || snapshot.tests?.executed || snapshot.git?.available || options.humanIntervention);
    if (!hasPhysicalEvidence) {
      return { valid: true, jevDecisionMs: null, stateTag: 'FUSE', decision: { action: 'fuse_escalate_coordinator', targetSeat: 'NONE', reasonCode: 'missing_reality_or_state_tag' } };
    }

    const failed = snapshot.tests?.executed && snapshot.tests.exitCode !== 0;
    const reviewSeat = Object.keys(task.pipeline?.seats || {}).find(key => /review|审查/i.test(key));
    const review = task.pipeline?.reviewer || task.pipeline?.review || task.pipeline?.seats?.reviewer || (reviewSeat && task.pipeline.seats[reviewSeat]);
    return {
      valid: true,
      jevDecisionMs: null,
      stateTag: null,
      decision: {
        action: failed ? 'return_to_worker' : (review ? 'dispatch_next_seat' : 'complete_notify_human'),
        targetSeat: failed ? (task.pipeline?.worker || task.context?.workerAgent || task.agent) : (review ? 'reviewer' : 'NONE'),
        reasonCode: failed ? 'tests_failed_return' : 'ready_for_review'
      }
    };
  }

  async _route(task, text, snapshot, options = {}) {
    if (snapshot.securityFence?.violated || snapshot.git?.securityFence?.violated) {
      return this._fuse(task, 'security_fence_violation', { decisionSource: 'realitySensor', jevDecisionMs: null, routingMode: this.routingMode });
    }
    if (this.taskTimeoutMs > 0 && Date.now() - (Number(task.createdAt) || Date.now()) > this.taskTimeoutMs) {
      return this._fuse(task, 'task_timeout', { decisionSource: 'guard', jevDecisionMs: null });
    }
    const maxRounds = Number(task.maxRounds) || this.maxRounds || 5;
    if ((Number(task.roundCount) || 0) > maxRounds) {
      return this._fuse(task, 'max_rounds_exceeded', { decisionSource: 'guard', jevDecisionMs: null });
    }

    const rawText = String(text || '');
    const reviewText = !options.humanIntervention && /\bCANNOT_REVIEW\b/i.test(rawText)
      ? splitReport(rawText).body.replace(/[*`]/g, '') : '';
    if (reviewText && (this.routingMode === 'rules' ||
        /^[-# \t]*(?:(?:放行判定|审查结论|最终审批结论|结论|verdict|status)\s*[:：]\s*)?\[?CANNOT_REVIEW\b/im.test(reviewText))) {
      const fuseMatch = /\[FUSE:\s*([^\]]+)\]/i.exec(reviewText);
      const fuseReason = (fuseMatch && fuseMatch[1] ? fuseMatch[1] : '').trim() || 'review_incomplete_or_oversized';
      return this._fuse(task, fuseReason, { decisionSource: 'cannot_review_guard', jevDecisionMs: null, routingMode: this.routingMode });
    }

    const humanMeta = options.humanIntervention ? { topicId: options.humanIntervention.topicId, at: options.humanIntervention.at } : null;
    const result = this.routingMode === 'rules'
      ? this._decideByRules(task, text, snapshot, options)
      : await this.jev({ task, realitySnapshot: snapshot, humanIntervention: options.humanIntervention, timeoutMs: options.timeoutMs });

    task.jevDecisionMs = this.routingMode === 'jev' ? (result.jevDecisionMs ?? null) : null;
    if (!result.valid) {
      const invalid = result.kind === 'invalid_decision';
      if (invalid) task.consecutiveInvalidJevDecisions = (task.consecutiveInvalidJevDecisions || 0) + 1;
      await this.scheduler.persist?.();
      if (!invalid || task.consecutiveInvalidJevDecisions >= 2) {
        return this._fuse(task, invalid ? 'consecutive_invalid_jev_decisions' : result.error, {
          jevDecisionMs: task.jevDecisionMs,
          routingMode: this.routingMode,
          decisionSource: 'jev',
          humanIntervention: humanMeta
        });
      }
      if (task.status !== TASK_STATUSES.PENDING_FINAL_ACCEPTANCE) task.status = TASK_STATUSES.RUNNING;
      await this._log(task, 'jev_decision', {
        jevDecisionMs: task.jevDecisionMs,
        routingMode: this.routingMode,
        decisionSource: 'jev',
        humanIntervention: humanMeta,
        invalidDecision: result.kind
      });
      await this.notifyInvalid({ taskId: task.taskId, task });
      return { status: task.status, taskId: task.taskId, invalidDecision: true };
    }

    if (this.routingMode === 'jev') task.consecutiveInvalidJevDecisions = 0;

    const decision = result.decision;
    const baseLog = {
      jevDecisionMs: task.jevDecisionMs,
      routingMode: this.routingMode,
      decisionSource: result.decisionSource || this.routingMode,
      verdict: result.verdict || null,
      targetSeat: decision.targetSeat,
      reasonCode: decision.reasonCode,
      humanIntervention: humanMeta,
      stateTag: result.stateTag || null,
      ...(options.eventType ? { eventType: options.eventType } : {})
    };

    if (decision.action === 'fuse_escalate_coordinator') {
      return this._fuse(task, decision.reasonCode, baseLog);
    }

    if (decision.action === 'return_to_worker' && result.stateTag === 'REJECT') {
      task.rejectRound = (Number(task.rejectRound) || 0) + 1;
      const limit = Number(this.maxRejectRounds) || 3;
      if (task.rejectRound > limit) {
        return this._fuse(task, `reject limit exceeded (${task.rejectRound} > ${limit})`, { ...baseLog, decisionSource: 'guard', rejectReason: result.rejectReason || null });
      }
      baseLog.rejectReason = result.rejectReason || null;
    }

    if (decision.action === 'complete_notify_human') {
      // Missing policy denotes an existing pre-upgrade task. A human request to
      // present results is not a new, successful review.
      const close = task.requireFinalAcceptance === false && !options.humanIntervention;
      task.status = close ? TASK_STATUSES.CLOSED : TASK_STATUSES.PENDING_FINAL_ACCEPTANCE;
      if (close) task.finalOutcome = 'review_passed';
      const eventType = close ? 'closed' : options.eventType || 'pending_acceptance';
      await this._log(task, eventType, { ...baseLog, fromAgent: options.fromAgent || null, status: task.status,
        finalOutcome: task.finalOutcome || null });
      try { await this.notifyAcceptance({ taskId: task.taskId, task }); } catch { /* direct transport failures do not reverse review */ }
      return { status: task.status, taskId: task.taskId };
    }

    const seats = resolveSeats(task);
    const back = decision.action === 'return_to_worker';
    let slot = seats.resolve(result.rejectTarget || decision.targetSeat);
    if (!back && !slot && this.routingMode === 'rules' && /^(reviewer|review)$/i.test(decision.targetSeat))
      slot = [...seats.bySeat.values()].find(s => s.review);
    let target = slot?.agent;
    if (back && (!result.rejectTarget || result.rejectTarget === seats.worker)) target = seats.worker;
    if (!target || (result.resolvedAgent && result.resolvedAgent !== target))
      return this._fuse(task, `unmapped seat: ${result.rejectTarget || decision.targetSeat}`, { ...baseLog, decisionSource: 'guard' });
    if (!back && slot.review) {
      const payloadLimit = checkReviewPayloadLimit(snapshot, {
        maxFiles: Number(task.maxReviewFiles ?? this.maxReviewFiles),
        maxLines: Number(task.maxReviewDiffLines ?? this.maxReviewDiffLines)
      });
      if (payloadLimit.exceeded) {
        return this._fuse(task, payloadLimit.reason, { ...baseLog, decisionSource: 'review_payload_guard', reviewPayload: payloadLimit });
      }
    }
    if (!back && seats.worker) task.context.workerAgent ||= seats.worker;
    return this._dispatch(task, target, options.fromAgent, text, decision.reasonCode, baseLog);
  }

  async handleReceipt(taskId, text, options = {}) {
    const { fromAgent = null, timeout = false, error = null, delegationId, stepSeq, receiptId } = options;
    const task = this.scheduler.tasks.get(taskId);
    if (!task) throw new Error(`Unknown TaskID: ${taskId}`);
    if (typeof delegationId !== 'string' || !delegationId.trim()) return { accepted: false, reason: 'missing_delegation_id', taskId, stepSeq: task.stepSeq };
    if (delegationId !== task.delegationId) return { accepted: false, reason: 'delegation_mismatch', taskId, stepSeq: task.stepSeq };
    if (!Number.isSafeInteger(stepSeq)) return { accepted: false, reason: 'invalid_step_seq', taskId, stepSeq: task.stepSeq };
    if ((task.receiptIds || []).includes(receiptId)) return { accepted: false, reason: 'duplicate_receipt_id', taskId, stepSeq: task.stepSeq };
    if (stepSeq <= task.stepSeq) return { accepted: false, reason: 'duplicate_receipt', taskId, stepSeq: task.stepSeq };
    if (typeof receiptId !== 'string' || !receiptId.trim()) return { accepted: false, reason: 'missing_receipt_id', taskId, stepSeq: task.stepSeq };
    if ([TASK_STATUSES.FUSED, TASK_STATUSES.CLOSED].includes(task.status)) return { accepted: false, reason: 'task_terminal_state', status: task.status, taskId, stepSeq: task.stepSeq };
    if (task.paused) return { accepted: false, reason: 'task_paused', status: task.status, taskId, stepSeq: task.stepSeq };
    if (timeout || error) return this._fuse(task, timeout ? 'timeout' : error?.message || String(error));

    task.stepSeq = stepSeq;
    task.totalTurns = (Number(task.totalTurns) || 0) + 1;
    task.roundCount = (Number(task.roundCount) || 0) + 1;
    task.receiptIds ||= [];
    task.receiptIds.push(receiptId);
    if (task.receiptIds.length > this.maxReceiptHistory) task.receiptIds.splice(0, task.receiptIds.length - this.maxReceiptHistory);
    await this.scheduler.persist?.();

    const snapshot = options.realitySnapshot || await this.realitySensor.collect({
      workDir: task.workDir,
      workerSummary: String(text).slice(0, 800),
      testCommand: options.testCommand || task.context?.testCommand,
      toolRecords: options.toolRecords
    });
    const evidence = (options.remoteReport || this.jev === decideJev) ? { ...snapshot, workerReport: text } : snapshot;
    return this._route(task, text, evidence, { ...options, fromAgent });
  }

  setRoutingMode(mode) {
    if (!['jev', 'rules'].includes(mode)) throw new TypeError('routingMode must be jev or rules');
    this.routingMode = mode;
    return this.routingMode;
  }

  async handleUserReply(text, { topicId = null, at = Date.now(), workerReport } = {}) {
    const reply = String(text || '');

    // 1. v3.0 seamless human takeover: natural language under a bound topicId (no [REJECT: TaskID] required)
    if (topicId) {
      const task = [...this.scheduler.tasks.values()].find(
        item => (item.topicId === topicId || item.context?.topicId === topicId) && ![TASK_STATUSES.CLOSED, TASK_STATUSES.FUSED].includes(item.status)
      );
      if (!task) return { wakeCoordinator: true, reason: 'no active task bound to topic' };
      const humanIntervention = { text: reply, topicId, at };
      task.paused = true;
      await this.scheduler.persist?.();
      try {
        if (/^(?:验收通过|通过验收|accept|approved)\s*[。！!]?$/i.test(reply)) {
          task.status = TASK_STATUSES.PENDING_FINAL_ACCEPTANCE;
          return await this.acceptTask(task.taskId);
        }
        if (task.status === TASK_STATUSES.PENDING_FINAL_ACCEPTANCE) {
          const normalizedReply = reply.trim().replace(/^(?:@\S+\s+)+/, '').trim();
          const negativeOrChange = /不满意|有问题|不可以|不能|别结案|不要|未通过|不通过|但是|不过|改一下|修改|返工|重做|加个|新增|还要/i;
          const plainAcceptance = /^(?:(?:很)?满意|没问题(?:了)?|可以了|结案(?:吧)?|可以结案|确认结案|验收通过|通过验收|accept|approved)(?:\s*[,，、]\s*|\s+)*(?:(?:很)?满意|没问题(?:了)?|可以了|结案(?:吧)?|可以结案|确认结案|验收通过|通过验收|accept|approved)?[。！!~～]?$/i;
          if (!negativeOrChange.test(normalizedReply) && plainAcceptance.test(normalizedReply)) {
            return await this.acceptTask(task.taskId);
          }
        }
        const snapshot = await this.realitySensor.collect({ workDir: task.workDir, workerSummary: 'human takeover', humanIntervention });
        return await this._route(task, reply, { ...snapshot, workerReport }, { humanIntervention, fromAgent: 'human', eventType: 'human_takeover' });
      } finally {
        task.paused = false;
        await this.scheduler.persist?.();
      }
    }

    // 2. Legacy rules fallback compatibility when no topicId is provided
    if (this.routingMode === 'rules') {
      const match = /^\[REJECT:\s*([^\]]+)\]\s*([\s\S]*)$/i.exec(reply);
      if (match) {
        const [, rejectTaskId, rejectNote] = match;
        const task = this.scheduler.tasks.get((rejectTaskId || '').trim());
        if (task && task.status === TASK_STATUSES.PENDING_FINAL_ACCEPTANCE) {
          const note = (rejectNote || '').trim();
          task.stepSeq = (Number(task.stepSeq) || 0) + 1;
          task.totalTurns = (Number(task.totalTurns) || 0) + 1;
          task.rejectRound = (Number(task.rejectRound) || 0) + 1;
          const worker = resolveSeats(task).worker;
          const res = await this._dispatch(task, worker, 'user', note, 'user_reject', {
            eventType: 'user_reject',
            stateTag: 'REJECT',
            userRejected: true,
            userRejectNote: note,
            jevDecisionMs: null,
            decisionSource: 'rules'
          });
          return { ...res, wakeCoordinator: false };
        }
      }
    }

    return { wakeCoordinator: true, reason: 'no active task bound to topic' };
  }

  async handleHumanIntervention(text, options) {
    return this.handleUserReply(text, options);
  }

  async acceptTask(taskId, { finalOutcome = 'accepted' } = {}) {
    const task = this.scheduler.tasks.get(taskId);
    const result = finalizeTask(task, finalOutcome);
    await this.scheduler.persist?.();
    await this._log(task, 'closed', { status: task.status, finalOutcome, jevDecisionMs: null });
    return result;
  }
}

module.exports = { SmartRouter, finalizeTask, USER_REJECT, TAG, isIgnoredReviewFile, checkReviewPayloadLimit, DEFAULT_MAX_REVIEW_FILES, DEFAULT_MAX_REVIEW_DIFF_LINES };
