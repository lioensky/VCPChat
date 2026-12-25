// 退出时：正在生成的回复停下、已生成的部分写进历史，再放行；开关开、关各一遍。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fixture as openFixture, scope, sse, text, waitFor } from './helpers/chat-stream-host-fixture.mjs';

const require = createRequire(import.meta.url);
const { saveRepliesForQuit, saveRepliesSync, within } = require('../modules/services/quitReplies.js');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue.js');
const { trackSavingWindows } = require('../modules/services/quitCleanup.js');
const fsExtra = require('fs-extra');
const { createTopicMessageAdmissionHost } = require('../modules/services/topicMessageAdmissionHost.js');

const SIDE = 'sidechat_1_ab';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const parts = f => ({ admission: f.admission, historyQueue: f.queue, sources: [f.chat], logger: { warn() {} } });
const quit = (f, timeoutMs = 3000) => saveRepliesForQuit({ ...parts(f), timeoutMs });
const shutdown = f => saveRepliesSync(parts(f));
/** main.js 退出清理的顺序：保存、关队列、最后再试一次。 */
async function leave(f) {
    const { complete } = await quit(f, 5000);
    await within(f.queue.dispose(), complete ? 5000 : 500);
    await f.queue.finishForQuit();
}
const topicFile = f => path.join(f.root, 'UserData', scope.itemId, 'topics', scope.topicId, 'history.json');
const pendingFiles = f => { try { return fs.readdirSync(path.join(f.root, 'UserData.pending')); } catch { return []; } };
/** 重开应用：同一份数据上的新队列。 */
const reopened = f => new HistoryMutationQueue({ userDataDir: path.join(f.root, 'UserData'), logger: { warn() {} } });
/**
 * 进程就此结束：把这一刻的数据照搬一份，用新队列重开两次。回复要么已在历史里，要么只在另存里；重开后内容完整、恰好一条，原有的消息不变。
 * 返回是否当场写进了历史。
 */
async function savedAcrossRestart(f, expected) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vchat-reopen-'));
    try {
        fs.cpSync(f.root, root, { recursive: true });
        const copy = { root }, history = () => JSON.parse(fs.readFileSync(topicFile(copy), 'utf8'));
        const saved = () => assistants(history()).map(reply => [reply.id, reply.content, reply.finishReason]);
        const others = () => history().filter(message => message.role !== 'assistant');
        const before = others(), direct = saved().length > 0;
        assert.deepEqual([saved(), pendingFiles(copy).length], direct ? [expected, 0] : [[], 1], '写进历史和另存，恰好一处');
        for (let restart = 0; restart < 2; restart++) {
            const queue = reopened(copy);
            await queue.mergePending();
            await queue.dispose();
            assert.deepEqual([saved(), others(), pendingFiles(copy)], [expected, before, []]);
        }
        return direct;
    } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
}
const leftovers = f => fs.readdirSync(path.dirname(topicFile(f))).filter(name => name.endsWith('.tmp'));
/** 别的程序开着历史文件，不许改名覆盖。 */
const occupy = (file, ms) => new Promise(resolve => {
    const script = `$f=[IO.File]::Open('${file}','Open','Read','Read'); 'locked'; Start-Sleep -Milliseconds ${ms}; $f.Close()`;
    spawn('powershell', ['-NoProfile', '-Command', script], { windowsHide: true }).stdout.once('data', resolve);
});
const toolCall = { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'Probe', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] };
const assistants = history => history.filter(message => message.role === 'assistant');
const settings = { sideChatStreamHost: true };
const fixture = openFixture;

async function streaming(f, parts) {
    const run = await f.send();
    await waitFor(() => f.network.stream, 'no request');
    for (const part of parts) f.network.stream.enqueue(sse(part));
    await pause(60);
    return run;
}

for (const core of ['rust', 'js']) for (const enabled of [true, false]) {
    const mode = `${enabled ? '开关开' : '开关关'}，${core}`;
    const fixture = (options = {}) => openFixture({ ...options, settings: { chatStreamCore: core, ...options.settings } });

    test(`${mode}：主聊已生成的部分写入一次，状态是已停止`, async () => {
        const f = await fixture({ enabled });
        try {
            const run = await streaming(f, [text('前半'), toolCall, text('后半')]);
            const before = f.writes.length;
            assert.deepEqual(await quit(f), { complete: true });
            const [reply, ...rest] = assistants(f.history());
            assert.deepEqual([rest.length, reply.id, reply.content, reply.finishReason, reply.isThinking], [0, run.id, '前半后半', 'cancelled', false]);
            assert.equal(reply.assistantSegments.filter(segment => segment.tool_calls).length, 1);
            assert.equal(f.history().at(-1).id, run.id);
            assert.equal(f.writes.length - before, 1);
            await pause(60);
            assert.equal(f.writes.length - before, 1, '迟到的收尾没有再写');
            assert.equal(f.network.aborted, true);
        } finally { await f.close(); }
    });

    test(`${mode}：侧聊已生成的部分写入一次`, async () => {
        const f = await fixture({ settings: { sideChatStreamHost: enabled } });
        try {
            const side = f.topicHistory(SIDE, [{ id: 'q', role: 'user', content: '问', timestamp: 1 }]);
            void f.request(f.doc, SIDE, 'r1');
            await waitFor(() => f.network.stream);
            for (const part of [text('前'), toolCall, text('后')]) f.network.stream.enqueue(sse(part));
            await pause(60);
            assert.deepEqual(await quit(f), { complete: true });
            const [reply, ...rest] = assistants(side.read());
            assert.deepEqual([rest.length, reply.id, reply.content, reply.finishReason, reply.agentId], [0, 'r1', '前后', 'cancelled', scope.itemId]);
            assert.equal(reply.assistantSegments.filter(segment => segment.tool_calls).length, 1);
        } finally { await f.close(); }
    });

    test(`${mode}：一个字都没收到时不写空回复，退出不等`, async () => {
        const f = await fixture({ enabled });
        try {
            await streaming(f, []);
            assert.deepEqual(await quit(f), { complete: true });
            assert.deepEqual(f.history().map(message => message.role), ['user']);
        } finally { await f.close(); }
    });

    test(`${mode}：已有终稿不覆盖`, async () => {
        const f = await fixture({ enabled });
        try {
            const run = await streaming(f, [text('全文')]);
            f.network.stream.enqueue(sse('[DONE]'));
            await waitFor(() => f.doc.packets.some(packet => packet.messageId === run.id && packet.type === 'end'));
            await f.consume(f.doc, run);
            await quit(f);
            assert.deepEqual(assistants(f.history()).map(reply => [reply.content, reply.finishReason]), [['全文', 'completed']]);
        } finally { await f.close(); }
    });

    test(`${mode}：排队的消息不推进，重开后照旧等用户继续`, async () => {
        const f = await fixture({ enabled });
        try {
            const run = await streaming(f, [text('一半')]);
            await f.admission.submit({ scope, message: { id: 'later', role: 'user', content: '排着的' }, triggerPolicy: 'reply' });
            await quit(f);
            await f.admission.release(scope, run.token, { saved: true });
            await pause(40);
            assert.equal(f.history().some(message => message.id === 'later'), false);
            assert.equal(f.doc.advances.length, 1);
            await f.admission.dispose();
            const next = await createTopicMessageAdmissionHost({ appDataRoot: f.root, historyQueue: f.queue, validate: async () => {},
                getMainWindow: () => null, ipcMain: { handle() {}, removeHandler() {} }, logger: { warn() {}, error() {} } });
            assert.deepEqual(next.service.snapshot(scope).map(entry => [entry.message.id, entry.state]), [['later', 'recovered']]);
            assert.equal(next.service.leases.size, 0);
            await next.dispose();
        } finally { await f.close(); }
    });

    test(`${mode}：写入卡住时到点放行，失败时马上放行`, async () => {
        for (const stuck of [true, false]) {
            const f = await fixture({ enabled });
            try {
                await streaming(f, [text('一半')]);
                const { write } = f.queue;
                let open;
                f.queue.write = stuck ? async (...args) => { await new Promise(resolve => { open = resolve; }); return write(...args); }
                    : async () => { throw new Error('磁盘已满'); };
                const started = Date.now();
                assert.deepEqual(await quit(f, 200), { complete: !stuck });
                assert.ok(Date.now() - started < 1500);
                if (stuck) assert.equal(await within(f.queue.dispose(), 50), false);
                open?.();
            } finally { await f.close(); }
        }
    });

    test(`${mode}：退出开始后不再发出新请求`, async () => {
        const f = await fixture({ enabled });
        try {
            await quit(f);
            const run = await f.doc.api.sendToVCP('http://controlled.invalid', '', [], { stream: true }, 'n1', false, { agentId: scope.itemId, topicId: scope.topicId });
            assert.equal(run.aborted, true);
            assert.equal(f.network.stream, undefined);
        } finally { await f.close(); }
    });

    test(`${mode}：关机时当场写完，随后的正常收尾不重复写`, async () => {
        const f = await fixture({ enabled });
        try {
            const run = await streaming(f, [text('一半')]);
            shutdown(f);
            assert.deepEqual(assistants(f.history()).map(reply => [reply.id, reply.content, reply.finishReason]), [[run.id, '一半', 'cancelled']]);
            await quit(f);
            assert.equal(assistants(f.history()).length, 1);
        } finally { await f.close(); }
    });

    test(`${mode}：正在改名的异步写入盖不掉关机时写的内容`, async () => {
        const f = await fixture({ enabled });
        const { writeJson } = fsExtra;
        try {
            await streaming(f, [text('一半')]);
            let go;
            const reached = new Promise(resolve => {
                fsExtra.writeJson = async (...args) => {
                    fsExtra.writeJson = writeJson;
                    await writeJson(...args);
                    resolve();
                    await new Promise(open => { go = open; });
                };
            });
            const other = f.queue.mutate(scope, history => history.map(message => ({ ...message, marked: 1 })));
            await reached;
            const queued = f.queue.mutate(scope, history => [...history, { id: 'n', role: 'user', content: '排着的写入' }]);
            shutdown(f);
            const check = () => {
                assert.deepEqual(assistants(f.history()).map(reply => reply.content), ['一半']);
                assert.equal(f.history()[0].marked, 1);
                assert.equal(f.history().filter(message => message.id === 'n').length, 1);
            };
            check();
            const saving = quit(f);
            await pause(30);
            go();
            await Promise.all([other, queued, saving]);
            check();
            assert.deepEqual(leftovers(f), []);
        } finally { fsExtra.writeJson = writeJson; await f.close(); }
    });

    test(`${mode}：关机时主进程自己正读着历史文件：原文件不动，回复另存，重开后并回一次`, async () => {
        const f = await fixture({ enabled });
        let reading;
        try {
            await streaming(f, [text('一半')]);
            reading = fs.openSync(topicFile(f), 'r'); // 异步读取要回到主线程才关得掉，同步写时等不来
            const before = fs.readFileSync(topicFile(f), 'utf8');
            shutdown(f);
            assert.equal(fs.readFileSync(topicFile(f), 'utf8'), before);
            assert.equal(pendingFiles(f).length, 1);
            fs.closeSync(reading);
            reading = null;
            for (let restart = 0; restart < 2; restart++) {
                await reopened(f).mergePending();
                assert.deepEqual(assistants(f.history()).map(reply => reply.content), ['一半']);
                assert.deepEqual(pendingFiles(f), []);
            }
            assert.deepEqual(leftovers(f), []);
        } finally { if (reading) fs.closeSync(reading); await f.close(); }
    });

    test(`${mode}：第一次没写上的，之后的退出步骤补写`, async () => {
        const f = await fixture({ enabled });
        const { renameSync } = fsExtra;
        try {
            await streaming(f, [text('一半')]);
            fsExtra.renameSync = (from, to) => { if (to === topicFile(f)) throw Object.assign(new Error('占用'), { code: 'EPERM' }); renameSync(from, to); };
            saveRepliesSync({ ...parts(f), retryMs: 0 });
            assert.deepEqual(assistants(f.history()), []);
            fsExtra.renameSync = renameSync;
            assert.equal(pendingFiles(f).length, 1);
            await quit(f);
            assert.deepEqual(assistants(f.history()).map(reply => reply.content), ['一半']);
            assert.deepEqual(pendingFiles(f), [], '写上之后不再留着');
        } finally { fsExtra.renameSync = renameSync; await f.close(); }
    });

    test(`${mode}：正常退出卡在写入时又关机，当场写完`, async () => {
        const f = await fixture({ enabled });
        try {
            await streaming(f, [text('一半')]);
            const { write } = f.queue;
            let open;
            f.queue.write = async (...args) => { await new Promise(resolve => { open = resolve; }); return write(...args); };
            const saving = quit(f);
            await pause(40);
            shutdown(f);
            assert.deepEqual(assistants(f.history()).map(reply => reply.content), ['一半']);
            f.queue.write = write;
            open();
            await saving;
            assert.equal(assistants(f.history()).length, 1);
        } finally { await f.close(); }
    });

    test(`${mode}：刚生成完、窗口还没存时退出或关机，全文写入`, async () => {
        for (const how of [quit, shutdown]) {
            const f = await fixture({ enabled });
            try {
                const run = await streaming(f, [text('全文')]);
                f.network.stream.enqueue(sse('[DONE]'));
                await waitFor(() => f.doc.packets.some(packet => packet.messageId === run.id && packet.type === 'end'));
                await how(f);
                // 关机时主进程可能正为存这条终稿读着历史，同步写时关不上它，只能另存；正常退出等得到，必须写进历史。
                const direct = await savedAcrossRestart(f, [[run.id, '全文', 'completed']]);
                if (how === quit) assert.equal(direct, true);
            } finally { await f.close(); }
        }
    });

    test(`${mode}：退出开始后，窗口用旧历史整份保存盖不掉停下的回复`, async () => {
        const f = await fixture({ enabled });
        try {
            await streaming(f, [text('一半')]);
            const stale = f.history();
            await quit(f);
            const saved = await f.handlers.get('save-chat-history')({}, scope.itemId, scope.topicId, stale, {});
            assert.equal(saved.success, true);
            assert.deepEqual(assistants(f.history()).map(reply => reply.content), ['一半']);
        } finally { await f.close(); }
    });

    test(`${mode}：历史文件被占几秒时退出，回复和窗口的终稿都保住`, { skip: process.platform !== 'win32' }, async () => {
        await Promise.all([[4000, false], [4000, true], [5400, false]].map(async ([ms, windowSave]) => {
            const f = await fixture({ enabled });
            try {
                const reply = windowSave ? ['x', '一半', undefined] : [(await streaming(f, [text('一半')])).id, '一半', 'cancelled'];
                await occupy(topicFile(f), ms);
                const save = windowSave && f.queue.replace(scope, [{ id: 'x', role: 'assistant', content: '一半' }]);
                await leave(f);
                // 5.4 秒接近退出等待的总时限（约 6 秒），机器忙时占用结束得更晚，轮到另存；4 秒的必须写进历史。
                const direct = await savedAcrossRestart(f, [reply]);
                if (ms < 5000) assert.equal(direct, true, `${ms} ${windowSave}`);
                if (!direct) await waitFor(() => !leftovers(f).length); // 放弃的写入稍后自己清掉临时文件；真退出时在进程结束前清
                assert.deepEqual(leftovers(f), []);
                await save;
                const { length } = assistants(f.history());
                assert.ok(direct ? length === 1 : length <= 1, `之后不重复写：${length}`); // 测试进程还活着，占用结束后可能补写一次
            } finally { await f.close(); }
        }));
    });
}

test('侧聊迟存的回复放回原位，关机时写入的位置也一样', async () => {
    for (const how of [quit, shutdown]) {
        const f = await fixture({ settings });
        try {
            const side = f.topicHistory(SIDE, [{ id: 'q', role: 'user', content: '问', timestamp: 1 }]);
            void f.request(f.doc, SIDE, 'r1');
            await waitFor(() => f.network.stream);
            f.network.stream.enqueue(sse(text('答1')));
            await pause(50);
            f.control.failWrites = 1;
            f.network.stream.enqueue(sse('[DONE]'));
            await waitFor(() => f.doc.packets.some(packet => packet.type === 'end'));
            await pause(50);
            side.write([...side.read(), { id: 'q2', role: 'user', content: '问2', timestamp: Date.now() + 5 }]);
            await how(f);
            assert.deepEqual(side.read().map(message => message.content), ['问', '答1', '问2']);
        } finally { await f.close(); }
    }
});

test('交回窗口后仍没存上的侧聊回复，退出时再试一次；窗口已删掉的不写回', async () => {
    for (const deleted of [false, true]) {
        const f = await fixture({ settings });
        try {
            const target = { ...scope, topicId: SIDE };
            const side = f.topicHistory(SIDE, [{ id: 'q', role: 'user', content: '问', timestamp: 1 }]);
            void f.request(f.doc, SIDE, 'r1');
            await waitFor(() => f.network.stream);
            f.network.stream.enqueue(sse(text('答1')));
            await pause(50);
            f.control.failWrites = 2;
            f.network.stream.enqueue(sse('[DONE]'));
            await waitFor(() => f.doc.packets.some(packet => packet.type === 'end'));
            await pause(30);
            const { terminalMessage } = f.doc.packets.findLast(packet => packet.type === 'end');
            assert.equal((await f.doc.api.topicAdmissionPersistAssistant(target, terminalMessage)).success, false);
            if (deleted) await f.queue.replace(target, side.read(), { requireExisting: true });
            await quit(f);
            assert.deepEqual(side.read().map(message => message.content), deleted ? ['问'] : ['问', '答1']);
        } finally { await f.close(); }
    }
});

test('窗口迟迟没存的终稿，过了时限退出时不再替它写', async t => {
    const f = await fixture();
    try {
        f.queue.hold(scope, { id: 'old', role: 'assistant', content: '旧' }, { temporary: true });
        t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 31000 });
        await quit(f);
        assert.deepEqual(f.history(), []);
    } finally { t.mock.timers.reset(); await f.close(); }
});

test('用户已撤回的一问一答不会因退出又写回来', async () => {
    const f = await fixture({ settings });
    try {
        const run = await streaming(f, [text('一半')]);
        const userMessageId = f.history()[0].id;
        const removal = f.doc.api.retractStreamReply(scope, run.token, { userMessageId, messageId: run.id });
        assert.ok(removal);
        assert.deepEqual(await quit(f), { complete: true });
        await removal;
        assert.deepEqual(f.history(), []);
    } finally { await f.close(); }
});

describe('没写上的回复下次启动并回', () => {
    const reply = (id, more) => ({ id, role: 'assistant', content: `答${id}`, timestamp: 2, finishReason: 'cancelled', ...more });
    const q = (id, timestamp) => ({ id, role: 'user', content: '问', timestamp });
    /** 历史被读着时关机，留下待并回的文件。 */
    function interrupted(scope, history, message) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vchat-pending-'));
        const open = () => new HistoryMutationQueue({ userDataDir: path.join(root, 'UserData'), logger: { warn(...args) { logs.push(args.join(' ')); } } });
        const logs = [], dir = path.join(root, 'UserData.pending');
        const file = path.join(root, 'UserData', scope.itemId, 'topics', scope.topicId, 'history.json');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(history));
        const reading = fs.openSync(file, 'r');
        try { saveRepliesSync({ historyQueue: open(), sources: [{ partialReplies: () => [{ scope, message }] }], retryMs: 0, logger: { warn() {} } }); }
        finally { fs.closeSync(reading); }
        const files = () => fs.readdirSync(dir).map(name => path.join(dir, name));
        assert.deepEqual([JSON.parse(fs.readFileSync(file, 'utf8')), files().length], [history, 1]);
        return { root, file, logs, open, files, read: () => JSON.parse(fs.readFileSync(file, 'utf8')), done: () => fs.rmSync(root, { recursive: true, force: true }) };
    }
    const ids = history => history.map(message => message.id);
    const only = { skip: process.platform !== 'win32' }; // 只有 Windows 会因为文件开着而拒绝改名

    test('单聊并回到末尾，侧聊、群聊按时间放回原位', only, async () => {
        for (const [target, expected] of [[scope, ['q', 'q2', 'r']], [{ ...scope, topicId: SIDE }, ['q', 'r', 'q2']], [{ itemType: 'group', itemId: 'g1', topicId: 't1' }, ['q', 'r', 'q2']]]) {
            const f = interrupted(target, [q('q', 1), q('q2', 3)], reply('r'));
            try {
                await f.open().mergePending();
                assert.deepEqual([ids(f.read()), f.files()], [expected, []]);
            } finally { f.done(); }
        }
    });

    test('启动时没并上，第一次读取就带上；读到之后用户删掉的不再回来', only, async () => {
        const f = interrupted(scope, [q('q', 1)], reply('r'));
        try {
            for (const read of ['read', 'readCached']) assert.deepEqual(ids(await f.open()[read](scope)), ['q', 'r']);
            const queue = f.open();
            await queue.readCached(scope, { clone: false });
            await queue.replace(scope, [q('q', 1)], { requireExisting: true });
            assert.deepEqual(f.files(), []);
            await f.open().mergePending();
            assert.deepEqual(ids(f.read()), ['q']);
        } finally { f.done(); }
    });

    test('还没读过就整份保存的旧历史盖不掉它', only, async () => {
        const f = interrupted(scope, [q('q', 1)], reply('r'));
        try {
            await f.open().replace(scope, [q('q', 1)], { requireExisting: true });
            assert.deepEqual([ids(f.read()), f.files()], [['q', 'r'], []]);
        } finally { f.done(); }
    });

    test('已有终稿的不改；并回后还没删文件就退出，重开不重复', only, async () => {
        const f = interrupted(scope, [q('q', 1)], reply('r'));
        try {
            const [file] = f.files(), saved = fs.readFileSync(file);
            fs.writeFileSync(f.file, JSON.stringify([q('q', 1), reply('r', { content: '终稿', finishReason: 'completed' })]));
            await f.open().mergePending();
            assert.deepEqual([f.read()[1].content, f.files()], ['终稿', []]);
            fs.writeFileSync(file, saved);
            await f.open().mergePending();
            assert.deepEqual([ids(f.read()), f.files()], [['q', 'r'], []]);
        } finally { f.done(); }
    });

    test('待并回的文件删不掉时清空内容，之后删除的回复不会回来', only, async () => {
        const f = interrupted(scope, [q('q', 1)], reply('r'));
        const { unlinkSync } = fsExtra;
        try {
            fsExtra.unlinkSync = () => { throw Object.assign(new Error('占用'), { code: 'EPERM' }); };
            await f.open().mergePending();
            assert.deepEqual(ids(f.read()), ['q', 'r']);
            fs.writeFileSync(f.file, JSON.stringify([q('q', 1)]));
            fsExtra.unlinkSync = unlinkSync;
            await f.open().mergePending();
            assert.deepEqual([ids(f.read()), f.files()], [['q'], []]);
        } finally { fsExtra.unlinkSync = unlinkSync; f.done(); }
    });

    test('话题已删除的丢弃，已归档的留到恢复之后', only, async () => {
        const f = interrupted(scope, [q('q', 1)], reply('r'));
        try {
            const topic = path.dirname(f.file), archived = path.join(path.dirname(path.dirname(topic)), 'archived-topics', scope.topicId);
            fs.mkdirSync(path.dirname(archived), { recursive: true });
            fs.renameSync(topic, archived);
            await f.open().mergePending();
            assert.equal(f.files().length, 1);
            fs.renameSync(archived, topic);
            const [file] = f.files(), saved = fs.readFileSync(file);
            await f.open().mergePending();
            assert.deepEqual([ids(f.read()), f.files()], [['q', 'r'], []]);
            fs.writeFileSync(file, saved);
            fs.rmSync(topic, { recursive: true });
            await f.open().mergePending();
            assert.deepEqual([fs.existsSync(topic), f.files()], [false, []]);
        } finally { f.done(); }
    });

    test('一个不合法的旁存文件不影响其他话题并回', only, async () => {
        const f = interrupted(scope, [q('q', 1)], reply('r'));
        try {
            const bad = path.join(path.dirname(f.files()[0]), '0.json');
            fs.writeFileSync(bad, JSON.stringify({ scope: { itemId: 'x', itemType: 'other', topicId: 't' }, replies: [reply('z')] }));
            f.logs.length = 0;
            await f.open().mergePending();
            assert.deepEqual([ids(f.read()), f.files(), f.logs.length], [['q', 'r'], [bad], 1]);
        } finally { f.done(); }
    });

    test('话题目录还在、历史文件暂时不见时先留着', only, async () => {
        const f = interrupted(scope, [q('q', 1)], reply('r'));
        try {
            fs.renameSync(f.file, `${f.file}.away`);
            await f.open().mergePending();
            assert.equal(f.files().length, 1);
            fs.renameSync(`${f.file}.away`, f.file);
            await f.open().mergePending();
            assert.deepEqual([ids(f.read()), f.files()], [['q', 'r'], []]);
        } finally { f.done(); }
    });

    test('旁存期间磁盘上多出外部写入的回复，并回后它仍在', only, async () => {
        const f = interrupted(scope, [q('q', 1), reply('synced')], reply('first'));
        const reading = fs.openSync(f.file, 'r');
        try {
            const queue = f.open();
            const stale = queue.replace(scope, [q('q', 1), reply('new')], { requireExisting: true }).catch(() => {});
            queue.flushForQuit({ last: true });
            // 还原成进程在这一刻结束时的样子。
            const left = [f.file, ...f.files()].map(file => [file, fs.readFileSync(file)]);
            fs.closeSync(reading);
            await stale;
            for (const [file, bytes] of left) fs.writeFileSync(file, bytes);
            fs.writeFileSync(f.file, JSON.stringify([...f.read(), reply('later')]));
            for (let restart = 0; restart < 2; restart++) {
                await f.open().mergePending();
                assert.deepEqual([ids(f.read()).sort(), f.files()], [['first', 'later', 'new', 'q', 'synced'], []]);
            }
        } finally { try { fs.closeSync(reading); } catch { /* 已关 */ } f.done(); }
    });

    test('待并回的文件或历史损坏：都原样留着并记日志，话题照常打开', only, async () => {
        const f = interrupted(scope, [q('q', 1)], reply('r'));
        try {
            const [file] = f.files(), saved = fs.readFileSync(file, 'utf8');
            for (const broken of ['{坏', '{"scope":{"itemId":"../x","topicId":"t"},"replies":[]}', '[]']) {
                fs.writeFileSync(file, broken);
                f.logs.length = 0;
                const queue = f.open();
                await queue.mergePending();
                assert.deepEqual([ids(await queue.read(scope)), fs.readFileSync(file, 'utf8'), f.logs.length], [['q'], broken, 1]);
            }
            fs.writeFileSync(file, saved);
            fs.writeFileSync(f.file, '{坏');
            f.logs.length = 0;
            await f.open().mergePending();
            assert.deepEqual([fs.readFileSync(f.file, 'utf8'), fs.readFileSync(file, 'utf8'), f.logs.length], ['{坏', saved, 1]);
        } finally { f.done(); }
    });
});

describe('退出时的同步补写与进行中的异步写入', () => {
    const target = { itemId: 'a', topicId: 't' }, add = id => history => [...history, { id, role: 'user' }];
    const ids = history => history.map(message => message.id);
    async function topic(run) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vchat-quit-race-'));
        const queue = new HistoryMutationQueue({ userDataDir: path.join(root, 'UserData'), logger: { warn() {} } });
        const file = queue.getHistoryPath('a', 't'), dir = path.dirname(file);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, JSON.stringify([{ id: 'u', role: 'user' }]));
        const { rename } = fsExtra;
        try { await run({ root, queue, file, dir, read: () => JSON.parse(fs.readFileSync(file, 'utf8')), saved: () => { try { return fs.readdirSync(path.join(root, 'UserData.pending')); } catch { return []; } } }); }
        finally { fsExtra.rename = rename; await Promise.race([queue.dispose(), pause(500)]); fs.rmSync(root, { recursive: true, force: true }); }
    }
    const stopped = { scope: target, message: { id: 'k', role: 'assistant', content: '一半', timestamp: 1 } };

    test('改名已经发出时不删它的临时文件；还没落定就先另存，落定后补写', () => topic(async f => {
        const { rename } = fsExtra;
        let land;
        const issued = new Promise(resolve => { fsExtra.rename = async (...args) => { resolve(args[0]); await new Promise(go => { land = go; }); return rename(...args); }; });
        const first = f.queue.mutate(target, add('m')), temp = await issued;
        const later = f.queue.mutate(target, add('n'));
        f.queue.beginQuit([stopped]);
        f.queue.flushForQuit();
        assert.equal(fs.existsSync(temp), true);
        assert.deepEqual([ids(f.read()), f.saved().length], [['u'], 1]);
        fsExtra.rename = rename;
        land();
        await Promise.all([first, later]);
        await f.queue.idle();
        assert.deepEqual([ids(f.read()).sort(), f.saved()], [['k', 'm', 'n', 'u'], []]);
        assert.deepEqual(fs.readdirSync(f.dir).filter(name => name.endsWith('.tmp')), []);
    }));

    test('真实改名与同步补写反复相撞，历史不消失、不丢改动', () => topic(async f => {
        const { rename } = fsExtra;
        for (let round = 0; round < 150; round++) {
            const queue = new HistoryMutationQueue({ userDataDir: path.join(f.root, 'UserData'), logger: { warn() {} } });
            fs.writeFileSync(f.file, JSON.stringify([{ id: 'u', role: 'user' }]));
            const issued = new Promise(resolve => { fsExtra.rename = (...args) => { const moving = rename(...args); resolve(); return moving; }; });
            const writes = [queue.mutate(target, add('m')), queue.mutate(target, add('n'))];
            await issued;
            const until = process.hrtime.bigint() + BigInt((round % 40) * 10000);
            while (process.hrtime.bigint() < until);
            queue.beginQuit([stopped]);
            queue.flushForQuit({ retryMs: round % 2 ? 100 : 0 });
            await Promise.all(writes);
            await queue.idle();
            queue.flushForQuit();
            assert.deepEqual(ids(f.read()).sort(), ['k', 'm', 'n', 'u'], `第 ${round} 轮`);
            assert.deepEqual(f.saved(), []);
        }
    }));

    test('正算到一半的异步改动不会用旧历史盖掉补写的内容', () => topic(async f => {
        let go;
        const slow = f.queue.mutate(target, async history => { await new Promise(resolve => { go ??= resolve; setTimeout(resolve, 100); }); return [...history, { id: 'notice', role: 'user' }]; });
        await pause(30);
        const later = f.queue.mutate(target, add('final'));
        f.queue.flushForQuit();
        go();
        await Promise.all([slow, later]);
        assert.deepEqual(ids(f.read()).sort(), ['final', 'notice', 'u']);
    }));

    test('最后一次也没写上时，不把它当成已写好，另存的留到下次', { skip: process.platform !== 'win32' }, () => topic(async f => {
        const { renameSync, rename } = fsExtra;
        const locked = () => Object.assign(new Error('占用'), { code: 'EPERM' });
        fsExtra.rename = async () => { throw locked(); };
        fsExtra.renameSync = (from, to) => { if (to === f.file) throw locked(); renameSync(from, to); };
        try {
            f.queue.beginQuit([stopped]);
            f.queue.flushForQuit();
            const write = f.queue.mutate(target, add('m')).then(() => 'saved', () => 'failed');
            await pause(60);
            f.queue.flushForQuit({ last: true });
            assert.equal(await write, 'failed');
            assert.equal(f.saved().length, 1);
        } finally { Object.assign(fsExtra, { renameSync, rename }); }
        await new HistoryMutationQueue({ userDataDir: path.join(f.root, 'UserData') }).mergePending();
        assert.deepEqual([ids(f.read()), f.saved()], [['u', 'k'], []]);
    }));

    test('正常退出的最后一次补写会让出主线程，主进程自己的读句柄关上后就写上', { skip: process.platform !== 'win32' }, () => topic(async f => {
        const reading = fs.openSync(f.file, 'r');
        setTimeout(() => fs.closeSync(reading), 120);
        f.queue.beginQuit([stopped]);
        const started = Date.now();
        await f.queue.finishForQuit();
        assert.deepEqual([ids(f.read()), f.saved()], [['u', 'k'], []]);
        assert.ok(Date.now() - started < 900);
    }));

    test('正常退出的最后一次补写最多等 1 秒，写不上的已另存', { skip: process.platform !== 'win32' }, () => topic(async f => {
        const reading = fs.openSync(f.file, 'r');
        try {
            f.queue.beginQuit([stopped]);
            const started = Date.now();
            await f.queue.finishForQuit();
            const took = Date.now() - started;
            assert.ok(took >= 900 && took < 1500, `${took}`);
            assert.deepEqual([ids(f.read()), f.saved().length], [['u'], 1]);
        } finally { fs.closeSync(reading); }
    }));

    test('最后一次补写之后又开始的写入，退出时不留下临时文件', { skip: process.platform !== 'win32' }, () => topic(async f => {
        const reading = fs.openSync(f.file, 'r');
        try {
            const { status, stderr } = spawnSync(process.execPath, ['-e', `
                const { HistoryMutationQueue } = require(${JSON.stringify(require.resolve('../modules/services/historyMutationQueue.js'))});
                const queue = new HistoryMutationQueue({ userDataDir: ${JSON.stringify(path.join(f.root, 'UserData'))}, logger: { warn() {} } });
                queue.flushForQuit({ last: true });
                queue.mutate({ itemId: 'a', topicId: 't' }, history => [...history, { id: 'm' }]);
                const temp = setInterval(() => { if (require('fs').readdirSync(${JSON.stringify(f.dir)}).some(name => name.endsWith('.tmp'))) process.exit(7); }, 5);
            `], { encoding: 'utf8', timeout: 20000 });
            assert.equal(status, 7, stderr);
            assert.deepEqual(fs.readdirSync(f.dir).filter(name => name.endsWith('.tmp')), []);
        } finally { fs.closeSync(reading); }
    }));

    test('话题已归档时整份保存仍报已归档', () => topic(async f => {
        fs.mkdirSync(path.join(f.dir, '../../archived-topics'));
        fs.renameSync(f.dir, path.join(f.dir, '../../archived-topics/t'));
        await assert.rejects(f.queue.replace(target, [], { requireExisting: true }), { code: 'TOPIC_ARCHIVED' });
    }));

    // 开关关闭时由窗口自己删，不经主进程。
    for (const gap of [0, 40]) test(`退出开始 ${gap} 毫秒后才到的撤回，回复不再写回来`, async () => {
        const f = await fixture({ enabled: true });
        try {
            const run = await f.send();
            await waitFor(() => f.network.stream);
            f.network.stream.enqueue(sse(text('一半')));
            await pause(60);
            const question = f.history()[0].id, quitting = quit(f);
            if (gap) await pause(gap);
            const result = await f.doc.api.retractStreamReply(scope, run.token, { userMessageId: question, messageId: run.id });
            await quitting;
            f.queue.flushForQuit({ last: true });
            assert.deepEqual([result.success, f.history()], [true, []]);
        } finally { await f.close(); }
    });
});

test('写不进去的文件不影响关机时其他回复的保存', () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vchat-quit-'));
    const file = topicId => path.join(userDataDir, 'a', 'topics', topicId, 'history.json');
    for (const topicId of ['bad', 'missing', 'good']) fs.mkdirSync(path.dirname(file(topicId)), { recursive: true });
    fs.writeFileSync(file('bad'), '不是 JSON');
    fs.writeFileSync(file('good'), '[]');
    const logger = { warn() {} };
    const reply = topicId => ({ scope: { itemId: 'a', topicId }, message: { id: `m-${topicId}`, role: 'assistant', content: '半' } });
    saveRepliesSync({ historyQueue: new HistoryMutationQueue({ userDataDir, logger }), logger,
        sources: [{ partialReplies: () => { throw new Error('坏了'); } }, { partialReplies: () => [reply('bad'), reply('missing'), reply('good')] }] });
    assert.equal(fs.readFileSync(file('bad'), 'utf8'), '不是 JSON');
    assert.equal(fs.existsSync(file('missing')), false);
    assert.equal(JSON.parse(fs.readFileSync(file('good'), 'utf8')).length, 1);
    assert.deepEqual(['bad', 'good'].map(topicId => fs.readdirSync(path.dirname(file(topicId)))), [['history.json'], ['history.json']]);
    fs.rmSync(userDataDir, { recursive: true });
});

test('清理没做完时再次退出一律拦下，做完才放行', async () => {
    const source = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8');
    const handler = source.slice(source.indexOf("app.on('before-quit'"), source.indexOf("app.on('will-quit'"));
    let quitting, finish, cleanups = 0;
    const exits = [];
    const app = {
        on: (_name, listener) => { quitting = listener; },
        quit() { let prevented = false; quitting({ preventDefault() { prevented = true; } }); exits.push(prevented ? '拦下' : '放行'); },
    };
    const performQuitCleanup = () => { cleanups++; return new Promise(resolve => { finish = resolve; }); };
    new Function('app', 'BrowserWindow', 'performQuitCleanup', 'quitCleanup', `let isFinalizingQuit = false, quitCleanupDone = false, historyMutationQueue = null;\n${handler}`)(app, { getAllWindows: () => [] }, performQuitCleanup, { trackSavingWindows });
    app.quit();
    app.quit();
    finish();
    await pause(5);
    assert.deepEqual([exits, cleanups], [['拦下', '拦下', '放行'], 1]);
});

test('退出时等已经关掉、还在存对话的助手和语音窗口；看得见的、别的窗口都不等，到点放行', async () => {
    const window = (page, visible, minimized = false) => Object.assign(new EventEmitter(), { isDestroyed: () => false, isVisible: () => visible, isMinimized: () => minimized,
        webContents: { getURL: () => `file:///D:/app/${page}.html` } });
    const saving = [window('rust_assistant_engine/ui/assistant', false), window('Voicechatmodules/voicechat', false)];
    const others = [window('rust_assistant_engine/ui/assistant-bar', false), window('rust_assistant_engine/ui/assistant', true), window('Voicechatmodules/voicechat', false, true), window('main', false)];
    let saved = null;
    const waiting = trackSavingWindows([...saving, ...others])(3000).then(value => { saved = value; });
    await pause(20);
    saving[0].emit('closed');
    await pause(20);
    assert.equal(saved, null);
    saving[1].emit('closed');
    await waiting;
    assert.equal(saved, true);
    assert.equal(await trackSavingWindows(others)(3000), true);
    assert.equal(await trackSavingWindows([window('rust_assistant_engine/ui/assistant', false)])(20), false);
});

test('直接关掉看得见的最后一个窗口就退出，隐藏的工具条不算', () => {
    const source = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8');
    const handler = source.slice(source.indexOf("mainWindow.on('close'"), source.indexOf("mainWindow.on('closed'"));
    const close = (others, desktop = null, resident = null) => {
        let closing, quits = 0, prevented = false;
        const mainWindow = { on: (_name, listener) => { closing = listener; }, hide() {}, isVisible: () => true };
        const windows = [mainWindow, ...others.map(visible => ({ isVisible: () => visible }))];
        new Function('app', 'BrowserWindow', 'mainWindow', 'desktopHandlers', 'process', 'console', 'streamRuntime', handler)(
            { quit() { quits++; } }, { getAllWindows: () => windows }, mainWindow,
            { getDesktopWindow: () => desktop }, { platform: 'win32' }, { log() {} }, resident);
        closing({ preventDefault() { prevented = true; } });
        return [quits, prevented];
    };
    assert.deepEqual(close([]), [1, true]);
    assert.deepEqual(close([false]), [1, true]);
    assert.deepEqual(close([false, true]), [0, false]);
    assert.deepEqual(close([false], { isDestroyed: () => false }), [0, true]);
    // 驻留（modules/services/streamRuntime）：还有回复在主进程里生成才留下，否则与上面相同
    assert.deepEqual(close([false], null, { hold: window => Boolean(window), visible: () => ({ other: false }) }), [0, true]);
    assert.deepEqual(close([false], null, { hold: () => false, visible: () => ({ other: false }) }), [1, true]);
    assert.deepEqual(close([true], null, { hold: window => Boolean(window), visible: () => ({ other: true }) }), [0, true], '开着别的窗口也只隐藏，不销毁');
    assert.deepEqual(close([true], null, { hold: () => false, visible: () => ({ other: true }) }), [0, false], '驻留关闭时照旧');
    assert.deepEqual(close([true], null, { hold: () => false, visible: () => ({ other: false }) }), [1, true], '只有划词工具条弹着也退出');
});
