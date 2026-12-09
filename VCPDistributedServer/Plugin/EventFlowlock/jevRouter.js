'use strict';
const fs = require('node:fs');
const path = require('node:path');
const ACTIONS = {
  dispatch_next_seat: 'Implementation or step looks ready; dispatch to the next seat.',
  return_to_worker: 'ONLY when automated tests failed OR reviewer reported concrete code defects (BLOCK / REQUEST_CHANGES). NEVER use this when the reviewer returned CANNOT_REVIEW, ran out of budget, or could not finish reading.',
  complete_notify_human: 'Review approved (APPROVE / APPROVE_WITH_NOTES after full review) and checks passed; notify human for final acceptance.',
  fuse_escalate_coordinator: 'Blocked, unsafe, ambiguous, OR reviewer returned CANNOT_REVIEW / diff too large / token budget exceeded / incomplete review. Fuse task and escalate to coordinator.'
};
const REASONS = {
  tests_failed_return: 'Automated tests failed or produced error stack.',
  code_defect_return: 'Reviewer found concrete P0/P1 code defects requiring rework.',
  ready_for_review: 'Implementation completed and ready for independent review.',
  review_passed_complete: 'Review passed and ready for human acceptance.',
  review_incomplete_or_oversized: 'Diff exceeded review budget or reviewer could not finish reading; needs coordinator to split batch.',
  human_redirect: 'Human intervened in topic with new instruction.',
  security_fence_violation: 'Protected EventFlowlock core or blackbox file touched.',
  ambiguous_or_blocked: 'Unable to proceed safely; escalate to coordinator.'
};
const ACTION_KEYS = Object.keys(ACTIONS);
const REASON_KEYS = Object.keys(REASONS);
const STATE_KEYS = ['task_goal', 'current_seat', 'round', 'max_rounds', 'available_seats', 'reality_snapshot', 'human_intervention'];

function envValue(key, env = process.env, readFile = fs.readFileSync) {
  if (env[key] != null && String(env[key]).trim()) return String(env[key]).trim();
  for (const file of [path.resolve(__dirname, '..', '..', 'config.env'), path.resolve(__dirname, '..', '..', '..', '..', 'VCPToolBox', 'config.env')]) {
    try {
      const line = readFile(file, 'utf8').split(/\r?\n/).find(x => x.trim().startsWith(key + '='));
      if (line) return line.slice(line.indexOf('=') + 1).trim().replace(/^['"]|['"]$/g, '');
    } catch (error) { void error; }
  }
  return '';
}

function buildPayload(task = {}, snapshot = {}, humanIntervention = null, config = {}) {
  const candidates = config.availableSeats || task.availableSeats || task.context?.availableSeats || [];
  const seatList = [...new Set([
    ...(Array.isArray(candidates) ? candidates : []),
    task.currentWorker || task.workerAgent || task.context?.workerAgent || task.pipeline?.worker || '',
    config.coordinator || task.coordinatorAgent || 'Nova',
    'NONE'
  ].filter(Boolean).map(String))];
  const seatCriteria = Object.fromEntries(seatList.map(s => [s, s === 'NONE' ? 'No agent seat needed.' : `Route task to seat ${s}.`]));
  const state = {
    task_goal: task.goal || task.taskGoal || task.context?.taskGoal || task.context?.goal || '',
    current_seat: task.currentSeat || task.agent || '',
    round: Number(task.totalTurns) || 0,
    max_rounds: Number(task.maxRounds) || 5,
    available_seats: seatList,
    reality_snapshot: snapshot,
    human_intervention: humanIntervention || null
  };
  return {
    model: config.model || envValue('JEV_MODEL') || 'vllm-sr/d3-ultra',
    state,
    questions: {
      route_action: { type: 'choice', instructions: 'Choose the next routing action based on the physical reality snapshot and task goal.', criteria: ACTIONS },
      target_seat: { type: 'choice', instructions: 'Choose which seat should handle the next step.', criteria: seatCriteria },
      reason_code: { type: 'choice', instructions: 'Choose the primary reason code for this routing decision.', criteria: REASONS }
    }
  };
}

async function decide({ task = {}, realitySnapshot = {}, humanIntervention = null, timeoutMs = 15000, fetcher = globalThis.fetch, config = {} } = {}) {
  const t0 = Date.now();
  const finish = value => ({ ...value, jevDecisionMs: Date.now() - t0 });
  const url = config.url || envValue('JEV_API_URL');
  const key = config.apiKey || envValue('JEV_API_KEY');
  if (!url || typeof fetcher !== 'function') return finish({ valid: false, error: 'JEV unavailable', kind: 'request_error' });
  const payload = buildPayload(task, realitySnapshot, humanIntervention, { ...config, model: config.model || envValue('JEV_MODEL') });
  const allowedSeats = Object.keys(payload.questions.target_seat.criteria);
  const controller = new AbortController();
  let timer;
  try {
    timer = setTimeout(() => controller.abort(), Math.max(1, Number(timeoutMs) || 15000));
    const response = await fetcher(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    if (!response.ok) return finish({ valid: false, error: `JEV HTTP ${response.status}`, kind: 'request_error' });
    const data = await response.json();
    const answers = data.answers || data;
    const action = answers.route_action?.choice;
    const target = answers.target_seat?.choice;
    const reason = answers.reason_code?.choice;
    if (!ACTION_KEYS.includes(action) || !allowedSeats.includes(target) || !REASON_KEYS.includes(reason)) {
      return finish({ valid: false, error: 'invalid_decision', kind: 'invalid_decision' });
    }
    return finish({ valid: true, decision: { action, targetSeat: target, reasonCode: reason } });
  } catch (error) {
    return finish({ valid: false, error: error?.name === 'AbortError' ? 'JEV timeout' : 'JEV request failed', kind: error?.name === 'AbortError' ? 'timeout' : 'request_error' });
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { decide, buildPayload, envValue, ACTIONS: ACTION_KEYS, REASONS: REASON_KEYS, STATE_KEYS };
