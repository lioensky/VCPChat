'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { TaskScheduler, TASK_STATUSES } = require('../taskScheduler');
const { SmartRouter, isIgnoredReviewFile, checkReviewPayloadLimit } = require('../smartRouter');
const { RsiBlackbox } = require('../rsiBlackbox');

function makeRouter(overrides = {}) {
  const scheduler = new TaskScheduler();
  const dispatched = [];
  const fused = [];
  const router = new SmartRouter({
    scheduler,
    enqueue: async payload => { dispatched.push(payload); return { toAgent: payload.agent }; },
    wakeCoordinator: async payload => { fused.push(payload); },
    blackbox: new RsiBlackbox({ filePath: null }),
    ...overrides
  });
  return { scheduler, router, dispatched, fused };
}

test('isIgnoredReviewFile filters lockfiles, images, and logs but keeps code and .patch', () => {
  assert.equal(isIgnoredReviewFile('package-lock.json'), true);
  assert.equal(isIgnoredReviewFile('web/pnpm-lock.yaml'), true);
  assert.equal(isIgnoredReviewFile('assets/banner.PNG'), true);
  assert.equal(isIgnoredReviewFile('runtime/app.log'), true);
  assert.equal(isIgnoredReviewFile('logs/debug.txt'), true);
  assert.equal(isIgnoredReviewFile('src/smartRouter.js'), false);
  assert.equal(isIgnoredReviewFile('candidate_commit_diff.patch'), false);
});

test('checkReviewPayloadLimit ignores non-core files so normal small commits pass', () => {
  const snapshot = {
    git: {
      available: true,
      changedFiles: ['src/a.js', 'src/b.js', 'package-lock.json', 'assets/logo.png', 'logs/run.log'],
      diff: {
        files: [
          { file: 'src/a.js', insertions: 30, deletions: 10 },
          { file: 'src/b.js', insertions: 20, deletions: 5 },
          { file: 'package-lock.json', insertions: 8000, deletions: 4000 },
          { file: 'assets/logo.png', insertions: 0, deletions: 0 },
          { file: 'logs/run.log', insertions: 3000, deletions: 0 }
        ]
      }
    }
  };
  const check = checkReviewPayloadLimit(snapshot);
  assert.equal(check.exceeded, false);
  assert.equal(check.files, 2);
  assert.equal(check.lines, 65);
  assert.equal(check.ignoredFiles, 3);
});

test('SmartRouter fuses before dispatching oversized diff to reviewer seat', async () => {
  const { scheduler, router, dispatched, fused } = makeRouter({
    routingMode: 'jev',
    jev: async () => ({
      valid: true,
      jevDecisionMs: 12,
      decision: { action: 'dispatch_next_seat', targetSeat: '太易审查', reasonCode: 'ready_for_review' }
    })
  });
  const task = scheduler.create({
    taskId: 'EF-GUARD-OVERSIZE',
    agent: 'Kerr',
    delegationId: 'aa-delegation-oversize-1',
    pipeline: { worker: 'Kerr', reviewer: '太易审查', seats: { worker: 'Kerr', reviewer: '太易审查' } }
  });
  const bigSnapshot = {
    git: {
      available: true,
      changedFiles: Array.from({ length: 12 }, (_, i) => `src/mod_${i}.js`),
      diff: { files: [{ file: 'src/mod_0.js', insertions: 200, deletions: 50 }] }
    },
    tests: { executed: true, exitCode: 0 }
  };
  const res = await router.handleReceipt(task.taskId, 'done', {
    fromAgent: 'Kerr',
    delegationId: 'aa-delegation-oversize-1',
    stepSeq: 1,
    receiptId: 'rcpt-oversize-1',
    realitySnapshot: bigSnapshot
  });
  assert.equal(res.status, TASK_STATUSES.FUSED);
  assert.equal(dispatched.length, 0);
  assert.equal(fused.length, 1);
  assert.match(fused[0].reason, /review_payload_exceeded/);
});

test('SmartRouter fuses on CANNOT_REVIEW in jev mode without returning to worker', async () => {
  let jevCalled = false;
  const { scheduler, router, dispatched, fused } = makeRouter({
    routingMode: 'jev',
    jev: async () => {
      jevCalled = true;
      return {
        valid: true,
        jevDecisionMs: 10,
        decision: { action: 'return_to_worker', targetSeat: 'Kerr', reasonCode: 'tests_failed_return' }
      };
    }
  });
  const task = scheduler.create({
    taskId: 'EF-GUARD-CANNOT',
    agent: '太易审查',
    delegationId: 'aa-delegation-cannot-1',
    pipeline: { worker: 'Kerr', reviewer: '太易审查', seats: { worker: 'Kerr', reviewer: '太易审查' } }
  });
  const res = await router.handleReceipt(
    task.taskId,
    '放行判定：CANNOT_REVIEW\n已读 10/186 文件，超出预算。\n[FUSE: review_scope_exceeded]',
    {
      fromAgent: '太易审查',
      delegationId: 'aa-delegation-cannot-1',
      stepSeq: 1,
      receiptId: 'rcpt-cannot-1',
      realitySnapshot: { git: { available: true, changedFiles: ['src/a.js'] }, tests: { executed: false } }
    }
  );
  assert.equal(jevCalled, false);
  assert.equal(res.status, TASK_STATUSES.FUSED);
  assert.equal(dispatched.length, 0);
  assert.equal(fused.length, 1);
  assert.equal(fused[0].reason, 'review_scope_exceeded');
});
