// 窗口卸载的真实调用链：beforeunload → 主聊适配器 → 副屏控制器 → 侧聊拆卸。
// 归应用级宿主的回复只退订，其余情况与原来相同。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, tick } from './helpers/side-chat-surface-fixture.mjs';

async function generating(t, hosts, { stream = true } = {}) {
    const interrupts = [];
    let gate;
    const f = await fixture(t, {
        stream,
        app: { getChatStreamHosts: async () => hosts },
        interrupt: { async interrupt(id) { interrupts.push(id); return { success: false, error: 'closed' }; } },
        onSend: async (args, bridge) => {
            if (!stream) return new Promise(resolve => { gate = resolve; });
            bridge.accept({ type: 'data', messageId: args[4], context: args[6], chunk: '半截' });
            return { streamingStarted: true };
        },
    });
    f.submit('问题');
    for (let i = 0; i < 40; i++) await tick();
    assert.equal(f.requests.length, 1);
    return { f, interrupts, id: f.requests[0][4], finish: () => gate?.({ choices: [] }) };
}
const replies = f => f.getHistory().filter(message => message.role === 'assistant');

test('归宿主：窗口卸载不停止、不由窗口写下半截回复', async t => {
    const { f, interrupts } = await generating(t, { side: true });
    await f.unload();
    assert.deepEqual(interrupts, []);
    assert.deepEqual(replies(f), []);
    assert.equal(f.getHistory().at(-1).content, '问题');
});

test('不归宿主：窗口卸载仍按原来的方式停止', async t => {
    for (const hosts of [{ side: false }, null]) {
        const { f, interrupts, id } = await generating(t, hosts);
        await f.unload();
        assert.deepEqual(interrupts, [id]);
    }
});

test('归宿主的非流式回复不由宿主保存，窗口卸载时照原来停止', async t => {
    const { f, interrupts, id, finish } = await generating(t, { side: true }, { stream: false });
    await f.unload();
    assert.deepEqual(interrupts, [id]);
    finish();
});

test('归宿主：用户关标签仍会停止回复；标签随父话题删除时也停止', async t => {
    for (const options of [{}, { discard: true }]) {
        const { f, interrupts, id } = await generating(t, { side: true });
        await f.pane.closeTab('side', options);
        for (let i = 0; i < 20; i++) await tick();
        assert.deepEqual([...new Set(interrupts)], [id]);
    }
});
