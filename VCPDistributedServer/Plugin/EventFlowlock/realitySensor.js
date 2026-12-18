'use strict';
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const runFile = promisify(execFile);
const PROTECTED_CORE_PATTERNS = Object.freeze(['index.js','smartRouter.js','taskScheduler.js','jevRouter.js','realitySensor.js','rsiBlackbox.js','dispatcher.js','ledger.js','orphanHandoffDetector.js','schema.js','migrate.js','routing.js','watch.js','clock.js','vcpToolBridgeClient.js','plugin-manifest.json','ledger/blackbox-*.jsonl']);
const ALLOWED_TEST_RUNNERS = new Set(['node', 'npm', 'npx', 'pytest', 'vitest', 'jest', 'cargo']);
function resolveSafeRunner(cmd) {
  const raw = String(cmd || '').trim();
  if (!raw) throw new Error('Invalid testCommand');
  const hasPathSep = raw.includes('/') || raw.includes('\\') || path.basename(raw) !== raw;
  if (hasPathSep) {
    if (path.resolve(raw).toLowerCase() === path.resolve(process.execPath).toLowerCase()) {
      return process.execPath;
    }
    throw new Error(`Runner path is not allowed: ${raw}`);
  }
  const runnerName = raw.replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
  if (!ALLOWED_TEST_RUNNERS.has(runnerName)) throw new Error(`Unsupported test runner: ${runnerName}`);
  return raw;
}
function detectForbiddenEdits(changedFiles = []) {
  const protectedNames = new Set(PROTECTED_CORE_PATTERNS.slice(0, -1).map(x => x.toLowerCase()));
  const violatedFiles = [...new Set((changedFiles || []).map(String).filter(file => {
    const normalized = file.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    return protectedNames.has(normalized) || /^ledger\/blackbox-[^/]+\.jsonl$/.test(normalized);
  }))];
  return { violated: violatedFiles.length > 0, violatedFiles };
}
function truncate(value, max) { return String(value ?? '').slice(0, Math.max(0, max)); }
function normalizeToolRecords(records = []) {
  const list = Array.isArray(records) ? records : [];
  const failed = list.filter(r => r && (r.success === false || r.succeeded === false || /^(failed|error)$/i.test(String(r.status || ''))));
  const succeeded = list.filter(r => r && (r.success === true || r.succeeded === true || /^(success|succeeded)$/i.test(String(r.status || '')))).length;
  return { total: list.length, succeeded, failed: failed.length, recentFailures: failed.slice(-5).map(r => truncate(r.error || r.message || r.name || r.status || JSON.stringify(r), 200)) };
}
function parseCommand(command) {
  if (Array.isArray(command) && command.length && command.every(x => typeof x === 'string')) return [command[0], command.slice(1)];
  if (typeof command !== 'string' || !command.trim()) return null;
  const parts = command.match(/(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|([^\s]+))/g) || [];
  const args = parts.map(part => { const m = /^(?:"([\s\S]*)"|'([\s\S]*)'|(.*))$/.exec(part); const [, dbl, sgl, bare] = m; return dbl ?? sgl ?? bare; });
  return args.length ? [args[0], args.slice(1)] : null;
}
async function collectGit(workDir, timeout) {
  if (!workDir) return { available: false, reason: 'workDir is empty' };
  try {
    const options = { cwd: workDir, timeout, windowsHide: true, maxBuffer: 1024 * 1024 };
    const { stdout: status } = await runFile('git', ['status', '--porcelain'], options);
    const rows = status.split(/\r?\n/).filter(Boolean);
    const changedFiles = [], untrackedFiles = [];
    for (const row of rows) {
      const file = row.slice(3).split(' -> ').pop().replace(/^"|"$/g, '');
      if (!file) continue;
      changedFiles.push(file);
      if (row.slice(0, 2).includes('?')) untrackedFiles.push(file);
    }
    const [{ stdout: unstagedNumstat }, { stdout: cachedNumstat }] = await Promise.all([
      runFile('git', ['diff', '--numstat'], options),
      runFile('git', ['diff', '--cached', '--numstat'], options).catch(() => ({ stdout: '' }))
    ]);
    let insertions = 0, deletions = 0;
    const fileMap = new Map();
    for (const rawNumstat of [unstagedNumstat, cachedNumstat]) {
      for (const line of String(rawNumstat || '').split(/\r?\n/).filter(Boolean)) {
        const [add, del, ...name] = line.split('\t');
        const fileName = name.join('\t');
        if (!fileName) continue;
        const added = /^\d+$/.test(add) ? Number(add) : 0;
        const removed = /^\d+$/.test(del) ? Number(del) : 0;
        insertions += added;
        deletions += removed;
        const prev = fileMap.get(fileName) || { file: fileName, insertions: 0, deletions: 0 };
        prev.insertions += added;
        prev.deletions += removed;
        fileMap.set(fileName, prev);
      }
    }
    const details = [...fileMap.values()].slice(0, 20);
    const securityFence = detectForbiddenEdits(changedFiles);
    return { available: true, changedFiles: [...new Set(changedFiles)].slice(0, 200), untrackedFiles: [...new Set(untrackedFiles)].slice(0, 200), changedCount: changedFiles.length, diff: { changedFiles: details.length, insertions, deletions, files: details }, securityFence };
  } catch (error) { return { available: false, reason: truncate(error.message || error, 300) }; }
}
async function collectTestResult({ testRunner, testCommand, workDir, timeout, maxErrorChars }) {
  if (typeof testRunner !== 'function' && !testCommand) return { executed: false, exitCode: null, timedOut: false, durationMs: 0, errorStack: '' };
  const started = Date.now();
  try {
    let result;
    if (typeof testRunner === 'function') {
      let timer;
      try {
        result = await Promise.race([
          Promise.resolve().then(() => testRunner()),
          new Promise((_, reject) => { timer = setTimeout(() => { const e = new Error('Test runner timed out'); e.killed = true; reject(e); }, timeout); }),
        ]);
      } finally { clearTimeout(timer); }
    } else {
      const parsed = parseCommand(testCommand);
      if (!parsed) throw new Error('Invalid testCommand');
      const [cmd, cmdArgs] = parsed;
      const safeCmd = resolveSafeRunner(cmd);
      result = await runFile(safeCmd, cmdArgs, { cwd: workDir || process.cwd(), timeout, windowsHide: true, maxBuffer: 1024 * 1024 });
    }
    return { executed: true, exitCode: Number.isInteger(result?.exitCode) ? result.exitCode : (result?.code ?? 0), timedOut: false, durationMs: Date.now() - started, errorStack: truncate(result?.errorStack || result?.stderr || '', maxErrorChars) };
  } catch (error) { return { executed: true, exitCode: Number.isInteger(error.code) ? error.code : null, timedOut: Boolean(error.killed || error.signal === 'SIGTERM' || /timed out/i.test(error.message)), durationMs: Date.now() - started, errorStack: truncate(error.stack || error.message || error, maxErrorChars) }; }
}
async function collectRealitySnapshot(options = {}) {
  const maxErrorChars = Math.max(0, Number(options.maxErrorChars ?? 1500) || 0), maxSummaryChars = Math.max(0, Number(options.maxSummaryChars ?? 800) || 0);
  const [git, tests] = await Promise.all([collectGit(options.workDir, Number(options.timeout) || 10000), collectTestResult({ ...options, timeout: Number(options.timeout) || 10000, maxErrorChars })]);
  const securityFence = git.securityFence || { violated: false, violatedFiles: [] };
  const human = options.humanIntervention;
  return { git, tests, securityFence, toolRecords: normalizeToolRecords(options.toolRecords), workerSummary: truncate(options.workerSummary || '', maxSummaryChars), ...(human && typeof human === 'object' ? { humanIntervention: { text: truncate(human.text || '', 600), ...(human.topicId ? { topicId: truncate(human.topicId, 200) } : {}), ...(human.at !== undefined ? { at: human.at } : {}) } } : {}) };
}
class RealitySensor { constructor(options = {}) { this.options = options; } collect(overrides = {}) { return collectRealitySnapshot({ ...this.options, ...overrides }); } snapshot(overrides = {}) { return this.collect(overrides); } }
module.exports = { RealitySensor, collectRealitySnapshot, detectForbiddenEdits, PROTECTED_CORE_PATTERNS };
