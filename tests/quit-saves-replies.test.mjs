// 退出时：正在生成的回复停下、已生成的部分写进历史，再放行；开关开、关各一遍。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fixture, scope, sse, text, waitFor } from './helpers/chat-stream-host-fixture.mjs';

const require = createRequire(import.meta.url);
const { saveRepliesForQuit, saveRepliesSync, within } = require('../modules/services/quitReplies.js');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue.js');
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
    f.queue.flushForQuit({ retryMs: 1000, last: true });
}
const topicFile = f => path.join(f.root, 'UserData', scope.itemId, 'topics', scope.topicId, 'history.json');
const leftovers = f => fs.readdirSync(path.dirname(topicFile(f))).filter(name => name.endsWith('.tmp'));
/** 别的程序开着历史文件，不许改名覆盖。 */
const occupy = (file, ms) => new Promise(resolve => {
    const script = `$f=[IO.File]::Open('${file}','Open','Read','Read'); 'locked'; Start-Sleep -Milliseconds ${ms}; $f.Close()`;
    spawn('powershell', ['-NoProfile', '-Command', script], { windowsHide: true }).stdout.once('data', resolve);
});
const toolCall = { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'Probe', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] };
const assistants = history => history.filter(message => message.role === 'assistant');
const settings = { sideChatStreamHost: true };

async function streaming(f, parts) {
    const run = await f.send();
    await waitFor(() => f.network.stream, 'no request');
    for (const part of parts) f.network.stream.enqueue(sse(part));
    await pause(60);
    return run;
}

for (const enabled of [true, false]) {
    const mode = enabled ? '开关开' : '开关关';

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

    test(`${mode}：关机时主进程自己正读着历史文件，也能写上`, async () => {
        const f = await fixture({ enabled });
        let reading;
        try {
            await streaming(f, [text('一半')]);
            reading = fs.openSync(topicFile(f), 'r'); // 异步读取要回到主线程才关得掉，同步写时等不来
            shutdown(f);
            assert.deepEqual(assistants(f.history()).map(reply => reply.content), ['一半']);
            assert.deepEqual(leftovers(f), []);
        } finally { if (reading) fs.closeSync(reading); await f.close(); }
    });

    test(`${mode}：第一次没写上的，之后的退出步骤补写`, async () => {
        const f = await fixture({ enabled });
        const { renameSync, copyFileSync } = fsExtra;
        try {
            await streaming(f, [text('一半')]);
            fsExtra.renameSync = fsExtra.copyFileSync = () => { throw Object.assign(new Error('占用'), { code: 'EPERM' }); };
            saveRepliesSync({ ...parts(f), retryMs: 0 });
            assert.deepEqual(assistants(f.history()), []);
            Object.assign(fsExtra, { renameSync, copyFileSync });
            await quit(f);
            assert.deepEqual(assistants(f.history()).map(reply => reply.content), ['一半']);
        } finally { Object.assign(fsExtra, { renameSync, copyFileSync }); await f.close(); }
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
                assert.deepEqual(assistants(f.history()).map(reply => [reply.id, reply.content, reply.finishReason]), [[run.id, '全文', 'completed']]);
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

    test(`${mode}：历史文件被占几秒时退出，回复和窗口的终稿都写上`, { skip: process.platform !== 'win32' }, async () => {
        await Promise.all([[4000, false], [4000, true], [5400, false]].map(async ([ms, windowSave]) => {
            const f = await fixture({ enabled });
            try {
                if (!windowSave) await streaming(f, [text('一半')]);
                await occupy(topicFile(f), ms);
                const save = windowSave && f.queue.replace(scope, [{ id: 'x', role: 'assistant', content: '一半' }]);
                await leave(f);
                assert.deepEqual(assistants(f.history()).map(reply => reply.content), ['一半'], `${ms} ${windowSave}`);
                assert.deepEqual(leftovers(f), []);
                await save;
                assert.equal(assistants(f.history()).length, 1);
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
    new Function('app', 'BrowserWindow', 'performQuitCleanup', `let isFinalizingQuit = false, quitCleanupDone = false, historyMutationQueue = null;\n${handler}`)(app, { getAllWindows: () => [] }, performQuitCleanup);
    app.quit();
    app.quit();
    finish();
    await pause(5);
    assert.deepEqual([exits, cleanups], [['拦下', '拦下', '放行'], 1]);
});
