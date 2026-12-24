// 退出时：正在生成的回复停下、已生成的部分写进历史，再放行；开关开、关各一遍。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fixture, scope, sse, text, waitFor } from './helpers/chat-stream-host-fixture.mjs';

const require = createRequire(import.meta.url);
const { saveRepliesForQuit, saveRepliesSync, within } = require('../modules/services/quitReplies.js');
const { createTopicMessageAdmissionHost } = require('../modules/services/topicMessageAdmissionHost.js');

const SIDE = 'sidechat_1_ab';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const quit = (f, timeoutMs = 3000) => saveRepliesForQuit({ admission: f.admission, sources: [f.chat], timeoutMs, logger: { warn() {} } });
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
            saveRepliesSync({ admission: f.admission, historyQueue: f.queue, sources: [f.chat] });
            assert.deepEqual(assistants(f.history()).map(reply => [reply.id, reply.content, reply.finishReason]), [[run.id, '一半', 'cancelled']]);
            await quit(f);
            assert.equal(assistants(f.history()).length, 1);
        } finally { await f.close(); }
    });
}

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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vchat-quit-'));
    const file = name => path.join(dir, `${name}.json`);
    fs.writeFileSync(file('bad'), '不是 JSON');
    fs.writeFileSync(file('good'), '[]');
    const reply = topicId => ({ scope: { itemId: 'a', topicId }, message: { id: 'm', role: 'assistant', content: '半' } });
    saveRepliesSync({ historyQueue: { getHistoryPath: (_item, topic) => file(topic) }, logger: { warn() {} },
        sources: [{ partialReplies: () => { throw new Error('坏了'); } }, { partialReplies: () => [reply('bad'), reply('missing'), reply('good')] }] });
    assert.equal(fs.readFileSync(file('bad'), 'utf8'), '不是 JSON');
    assert.equal(fs.existsSync(file('missing')), false);
    assert.equal(JSON.parse(fs.readFileSync(file('good'), 'utf8')).length, 1);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['bad.json', 'good.json']);
    fs.rmSync(dir, { recursive: true });
});
