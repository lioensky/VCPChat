'use strict';

// One supervisor per run. No inherited VCP environment, shell or open terminal.
const fs = require('node:fs/promises');
const { watch } = require('node:fs');
const path = require('node:path');
const { spawn, fork, execFile } = require('node:child_process');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { userInfo } = require('node:os');

async function prepare(root, installed) {
  const key = path.join(root, 'master');
  if (!installed) {
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    if (process.platform === 'win32') {
      await promisify(execFile)(path.join(process.env.SystemRoot, 'System32', 'icacls.exe'),
        [root, '/inheritance:r', '/grant:r', userInfo().username + ':(OI)(CI)F'], { windowsHide: true });
    }
    try { await fs.writeFile(key, crypto.randomBytes(32), { mode: 0o600, flag: 'wx' }); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  const s = await fs.lstat(key);
  if (!s.isFile() || s.size !== 32 || (process.platform !== 'win32' && (s.mode & 0o077))) throw Error('Unsafe job key');
}

function launch(request) {
  const env = {};
  for (const name of ['SystemRoot', 'WINDIR', 'PATH', 'LANG', 'TMPDIR', 'TEMP', 'TMP'])
    if (process.env[name]) env[name] = process.env[name];
  return new Promise((resolve, reject) => {
    const proc = fork(__filename, [], { execArgv: [], detached: true, windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: { ...env, ELECTRON_RUN_AS_NODE: '1' } });
    const timer = setTimeout(() => done(Error('Supervisor handshake timed out')), 10000);
    function done(err) {
      clearTimeout(timer);
      if (proc.connected) proc.disconnect();
      proc.unref();
      if (err) reject(err); else resolve();
    }
    proc.once('error', done);
    proc.once('exit', () => done(Error('Supervisor stopped before accepting')));
    proc.once('message', ok => done(ok ? null : Error('Run already claimed or unavailable')));
    proc.send(request, err => { if (err) done(err); });
  });
}

async function supervise({ root, runId, jobId, key, profile, input }) {
  const dir = path.join(root, runId);
  const cwd = path.join(dir, 'output');
  await fs.mkdir(dir, { recursive: true });
  // An existing claim is never permission to start a second process.
  await fs.writeFile(path.join(dir, 'owner'), String(process.pid), { flag: 'wx' });
  await fs.mkdir(cwd);
  const cancel = path.join(dir, 'cancel');
  let child, cancelled = false, timer, text = Buffer.alloc(0), clipped = false;
  function stop() {
    if (cancelled) return;
    if (!child) { cancelled = true; return; }
    if (child.exitCode !== null || child.signalCode !== null) return;
    cancelled = child.kill();
    if (cancelled) timer = setTimeout(() => child.kill('SIGKILL'), profile.cancelGraceMs ?? 5000);
  }
  const watcher = watch(dir, (_, name) => { if (!name || name === 'cancel') fs.access(cancel).then(stop, () => {}); });
  try { await fs.access(cancel); stop(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8' };
  delete env.ELECTRON_RUN_AS_NODE;
  if (profile.program === process.execPath) env.ELECTRON_RUN_AS_NODE = '1';
  let status = 'cancelled', summary = '已取消';
  try {
    if (!cancelled) {
      child = spawn(profile.program, profile.args, { cwd, env, windowsHide: true, stdio: ['pipe','pipe','ignore'] });
      const closed = new Promise(resolve => {
        child.once('error', () => resolve('spawn'));
        child.once('close', (code, signal) => resolve(code ?? signal));
      });
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(input) + '\n');
      child.stdout.on('data', chunk => {
        const room = (profile.summaryBytes ?? 8192) - text.length;
        if (room > 0) text = Buffer.concat([text, chunk.subarray(0, room)]);
        if (room < chunk.length) clipped = true;
      });
      if (process.connected) process.send(true, () => {});
      const code = await closed;
      if (code === 0) {
        status = 'completed';
        summary = text.toString().trim() + (clipped ? '…' : '');
      } else if (!cancelled) {
        status = 'failed';
        summary = '程序执行失败：' + code;
      }
    } else if (process.connected) process.send(true, () => {});
  } finally { watcher.close(); clearTimeout(timer); }
  const body = JSON.stringify({ v: 2, jobId, generation: 1, runId, eventId: runId, status, summary });
  const mac = crypto.createHmac('sha256', Buffer.from(key, 'hex')).update(body).digest('hex');
  const file = path.join(root, 'inbox', runId + '.json');
  await fs.writeFile(file + '.tmp', JSON.stringify({ jobId, body, mac }), { flush: true });
  await fs.rename(file + '.tmp', file);
}

if (require.main === module) {
  process.once('message', request => supervise(request).catch(() => {
    if (process.connected) process.send(false, () => {});
    process.exitCode = 1;
  }));
}
module.exports = { prepare, launch };
