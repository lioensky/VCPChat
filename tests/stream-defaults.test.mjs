// 完全按默认设置（没有设置文件，不写任何开关）跑五个入口：归宿主、界面拿到全文、历史只写一次、临时会话不落盘。
import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, scope, sse, text, waitFor } from './helpers/chat-stream-host-fixture.mjs';
import { body, createWorld, pause } from './helpers/side-chat-history-simulation.mjs';

const ended = (doc, id) => doc.packets.some(packet => packet.messageId === id && ['end', 'error'].includes(packet.type));
const assistants = history => history.filter(message => message.role === 'assistant');

test('默认设置：主聊、侧聊、助手、语音都归宿主', async () => {
    const f = await fixture({ defaults: true });
    try { assert.deepEqual(await f.doc.api.getChatStreamHosts(), { main: true, side: true, assistant: true, voice: true }); } finally { await f.close(); }
});

test('默认设置：主聊回复写一次、归还占用；途中刷新接回；停止留下已生成的部分', async () => {
    const f = await fixture({ defaults: true });
    try {
        const run = await f.send();
        await run.result;
        f.network.stream.enqueue(sse(text('前半')));
        await waitFor(() => f.doc.text() === '前半');
        assert.ok(f.doc.packets.some(packet => packet.hosted));
        f.reload();
        f.doc = f.openDocument();
        f.network.stream.enqueue(sse(text('后半')));
        f.network.stream.enqueue(sse('[DONE]'));
        await f.consume(f.doc, run);
        await waitFor(() => !f.busy());
        assert.equal(f.doc.text(), '前半后半');
        assert.deepEqual(assistants(f.history()).map(message => [message.id, message.content]), [[run.id, '前半后半']]);

        const next = await f.send('再问');
        await next.result;
        f.network.stream.enqueue(sse(text('半句')));
        await waitFor(() => f.doc.text().endsWith('半句'));
        await f.doc.api.interruptVcpRequest({ messageId: next.id, closeLocal: true });
        await waitFor(() => assistants(f.history()).length === 2);
        assert.deepEqual([assistants(f.history())[1].content, assistants(f.history())[1].finishReason], ['半句', 'cancelled']);
    } finally { await f.close(); }
});

test('默认设置：侧聊走真实界面，发送、刷新、停止、关标签重开', async () => {
    const world = await createWorld({ history: [], fork: true, defaults: true }), { file, streams } = world;
    try {
        let page = await world.open();
        await waitFor(() => page.ready());
        world.submit('问1');
        await waitFor(() => streams.length === 1);
        world.write(streams[0], '前半');
        await pause(30);
        page = await world.open();
        world.write(streams[0], '后半');
        world.finish(streams[0]);
        await waitFor(() => page.ready() && !page.busy() && page.live().length === 2);
        assert.deepEqual(file.read().map(body), ['问1', '前半后半']);
        world.submit('问2');
        await waitFor(() => streams.length === 2);
        world.write(streams[1], '半句');
        await pause(60);
        page.doc.querySelector('.side-chat-stop-btn').click();
        await waitFor(() => !page.busy() && file.read().length === 4);
        assert.equal((await page.reopen()).closed, true);
        await waitFor(() => page.live().length === 4 && !page.busy());
        assert.deepEqual(page.live().map(body), ['问1', '前半后半', '问2', '半句']);
        assert.equal(world.f.activeSide(), false);
    } finally { await world.close(); }
});

for (const [name, topicId] of [['划词助手', 'assistant_chat'], ['语音', `voicechat_${scope.itemId}`]]) {
    test(`默认设置：${name}拿到全文和一次终态，不落盘；窗口刷新时断开上游`, async () => {
        const f = await fixture({ defaults: true });
        try {
            const doc = f.auxiliary();
            await f.request(doc, topicId, 'a1');
            for (const chunk of [text('一'), text('二'), '[DONE]']) f.network.stream.enqueue(sse(chunk));
            await waitFor(() => ended(doc, 'a1'));
            assert.equal(doc.text(), '一二');
            assert.equal(doc.packets.filter(packet => ['end', 'error'].includes(packet.type)).length, 1);
            assert.ok(doc.packets[0].hosted);
            await f.request(doc, topicId, 'a2');
            f.network.stream.enqueue(sse(text('三')));
            await waitFor(() => doc.text().endsWith('三'));
            doc.contents.emit('did-navigate', {}, 'x');
            await waitFor(() => f.network.aborted && !f.tasks().length);
            assert.equal(f.writes.length, 0);
        } finally { await f.close(); }
    });
}
// 群聊的默认设置由 tests/group-stream-host.test.mjs“设置里没有写开关时”覆盖：发言、邀请、重做三条入口。
