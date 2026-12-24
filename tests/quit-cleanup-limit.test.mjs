// 退出清理的总时限：某项服务一直停不下来，到点强制结束并放行，不丢历史、不留孤儿进程。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const quitReplies = require('../modules/services/quitReplies.js');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue.js');
const load = name => { try { return require(name); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; return null; } };
const quitCleanup = load('../modules/services/quitCleanup.js');
const never = () => new Promise(() => {});
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitFor = async predicate => {
    for (let i = 0; i < 200; i++) { if (predicate()) return true; await pause(25); }
    return false;
};

/** 用 main.js 里真实的 performQuitCleanup，服务换成替身，时限缩短。 */
function mainCleanup(services) {
    const source = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
    const start = source.indexOf('async function performQuitCleanup');
    const body = source.slice(start, source.indexOf('\n}\n', start) + 2);
    const calls = [], overdue = [];
    const record = name => () => { calls.push(name); };
    const scope = {
        quitReplies, console: { log() {}, warn() {}, error() {} },
        quitCleanup: { runQuitSteps: (steps, options) => quitCleanup.runQuitSteps(steps, { ...options, limitMs: 400, forceMs: 200, logger: { warn() {}, error() {} } }) },
        quitReplyParts: () => ({ historyQueue: services.historyMutationQueue, sources: [], logger: { warn() {} } }),
        mainWindow: null, composerDraftStore: { persistOnExitSync() {} },
        historyWatcherLeases: { dispose: record('watchers') }, getAgentMoodStore: () => null, appFeatures: { disposeAll: record('features') },
        localSttHandlers: { shutdown: record('stt') }, voiceHandlers: { shutdownVoiceInputEngine: record('voice'), forceStopVoiceInputEngine: record('voice!') },
        distributedServer: { stop: record('server'), forceStop: record('server!') },
        chatDataService: { stop: record('cds'), forceStop: record('cds!') }, loomManager: { shutdown: record('loom') },
        workspaceHandlers: { dispose: record('workspace') }, topicAdmissionHost: null, topicConversationResolver: null, pluginAgentOperationService: null,
        chartService: {}, chartHandlers: { shutdown: record('chart') }, stopAudioEngine: record('audio'), forceStopAudioEngine: record('audio!'),
        stabilityLog: { note: (_kind, fields) => overdue.push(fields), flush: async () => {} }, ...services,
    };
    const names = Object.keys(scope);
    const cleanup = new Function(...names, `let appQuitCleanupPromise = null;\n${body}\nreturn performQuitCleanup;`)(...names.map(name => scope[name]));
    return { cleanup, calls, overdue };
}

async function queueWith(topics) {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vchat-quit-'));
    const file = path.join(userDataDir, 'a', 'topics', 't', 'history.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(topics));
    return { queue: new HistoryMutationQueue({ userDataDir, logger: { warn() {} } }), read: () => JSON.parse(fs.readFileSync(file, 'utf8')),
        done: () => fs.rmSync(userDataDir, { recursive: true, force: true }) };
}

test('一项服务永不结束：到点放行，记下是哪一步，没停的都强制结束，期间新写的历史也落盘', async () => {
    const { queue, read, done } = await queueWith([]);
    const scope = { itemId: 'a', topicId: 't' };
    const run = mainCleanup({ historyMutationQueue: queue, distributedServer: {
        stop() {
            // 清理期间又有一次写入，卡在写临时文件
            const { writeJob } = queue;
            queue.writeJob = async (...args) => { await never(); return writeJob.apply(queue, args); };
            void queue.mutate(scope, history => [...history, { id: 'late', role: 'assistant', content: '晚到的' }]);
            return never();
        },
        forceStop() { run.calls.push('server!'); },
    } });
    try {
        assert.equal(await quitReplies.within(run.cleanup(), 3000), true, '到点应放行');
        assert.deepEqual(run.overdue.map(item => item.step), ['分布式服务器']);
        assert.equal(run.overdue[0].skipped.includes('VCP-CDS'), true);
        assert.deepEqual(run.calls.filter(name => name.endsWith('!')), ['server!', 'cds!', 'audio!']);
        assert.deepEqual(read().map(message => message.id), ['late']);
    } finally { done(); }
});

test('都能停下时按原来的顺序停，不强制结束；一步出错不影响后面的', async () => {
    const { queue, done } = await queueWith([]);
    const run = mainCleanup({ historyMutationQueue: queue, distributedServer: { stop: async () => { throw new Error('坏了'); } } });
    try {
        await run.cleanup();
        assert.deepEqual(run.calls, ['watchers', 'features', 'stt', 'voice', 'cds', 'loom', 'workspace', 'chart', 'audio']);
        assert.deepEqual(run.overdue, []);
    } finally { done(); }
});

test('强制结束分布式服务器：插件进程连同它启动的子进程一起结束，没轮到的插件也清理，别的进程不动', async t => {
    const manager = require('../VCPDistributedServer/Plugin.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vchat-plugin-'));
    const pidFile = path.join(dir, 'pid');
    fs.writeFileSync(path.join(dir, 'hang.js'), `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    const cleaned = [];
    let pid;
    try {
        manager.plugins.set('Hang', { name: 'Hang', basePath: dir, pluginType: 'synchronous', entryPoint: { command: 'node hang.js' }, communication: { timeout: 60000 } });
        manager.serviceModules.set('stuck', { module: { cleanup() { cleaned.push('stuck'); return never(); } } });
        manager.serviceModules.set('next', { module: { cleanup() { cleaned.push('next'); } } });
        void manager.executePlugin('Hang', null).catch(() => {});
        assert.ok(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8')));
        pid = Number(fs.readFileSync(pidFile, 'utf8'));
        void manager.shutdownAllPlugins();
        await pause(20);
        assert.deepEqual(cleaned, ['stuck']);
        manager.forceStop();
        assert.deepEqual(cleaned, ['stuck', 'next']);
        assert.equal(await waitFor(() => !alive(pid)), true, '插件进程仍在');
        assert.equal(alive(other.pid), true);
    } finally {
        other.kill();
        if (pid && alive(pid)) process.kill(pid);
        manager.plugins.delete('Hang');
        manager.serviceModules.clear();
        await waitFor(() => { try { fs.rmSync(dir, { recursive: true, force: true }); return true; } catch { return false; } });
    }
});
