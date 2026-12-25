import test from 'node:test';
import assert from 'node:assert/strict';
import { createMainChatStreamConsumer } from '../modules/renderer/mainChatStreamConsumer.js';

const marker = '<<<[END_ROLE_DIVIDE_USER]>>>';
const tick = () => new Promise(resolve => setImmediate(resolve));

for (const saveFailure of [false, true]) {
    test(`cancelled stream reaches compressor only after durable save: failure=${saveFailure}`, async () => {
        const { prepareCompactionState } = await import('../modules/chat/contextCompactionState.js');
        const { requestContextCompaction } = await import('../modules/chat/contextCompactionService.js');
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        const partial = `已执行 src/core/kbm.rs 检查，Revision: 12\n工具返回完整原文\n${marker}\n中止前最后收到的尾部`;
        let durable = [{ role: 'user', content: '修复问题，不删除文件。' }];
        let requestBody;
        const consumer = createMainChatStreamConsumer({
            messageId: 'cancelled-partial', context: { agentId: 'agent', topicId: 'topic' },
        }, {
            projectTerminal: async (_id, reason, context, payload) => {
                assert.equal(reason, 'cancelled');
                return { role: 'assistant', content: payload.fullResponse, context };
            },
            async persistTerminal(projected) {
                await gate;
                if (saveFailure) throw new Error('disk unavailable');
                durable = [...durable, projected];
                return projected;
            },
            async afterPersist() {
                await requestContextCompaction({
                    settings: { contextCompactionModel: 'compressor', vcpServerUrl: 'https://fixture.local/v1/chat/completions' },
                    state: prepareCompactionState(durable),
                    fetchImpl: async (_url, init) => {
                        requestBody = JSON.parse(init.body);
                        return { ok: true, json: async () => ({ choices: [{ message: { content: '压缩报告' } }] }) };
                    },
                });
            },
        });
        const saving = consumer.persist({
            terminal: { kind: 'cancelled' }, snapshot: { text: partial },
        });
        const outcome = saving.then(() => null, error => error);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(requestBody, undefined, 'must not compress while the partial reply is still saving');
        release();
        const error = await outcome;
        if (saveFailure) {
            assert.match(error.message, /disk unavailable/);
            assert.equal(requestBody, undefined);
            assert.equal(durable.length, 1);
        } else {
            assert.equal(error, null);
            assert.equal(requestBody.messages[1].content, durable[0].content);
            assert.equal(requestBody.messages[2].role, 'assistant');
            assert.equal(requestBody.messages[2].content, partial);
            assert.match(requestBody.messages.at(-1).content, /禁止续写/);
        }
    });
}
test('compression ready runs before receipt and coalesces growth without overlapping checks', async () => {
    const values = [];
    let release;
    const consumer = createMainChatStreamConsumer({
        messageId: 'ready', context: { agentId: 'a', topicId: 't' },
    }, {
        append() {},
        async onStreamContextGrowth(value) {
            values.push(value);
            if (values.length === 1) await new Promise(resolve => { release = resolve; });
        },
    });
    consumer.consume({ type: 'chunk', text: 'first' });
    await tick();
    assert.equal(values.length, 1);
    consumer.consume({ type: 'chunk', text: ' second' });
    consumer.consume({ type: 'chunk', text: ' latest' });
    await tick();
    assert.equal(values.length, 1);
    release();
    await new Promise(resolve => setTimeout(resolve, 130));
    assert.equal(values.length, 2);
    assert.equal(values[1].text, 'first second latest');
    consumer.consume({ type: 'chunk', text: ' pending' });
    consumer.dispose();
    assert.equal(values[1].isActive(), false);
    await new Promise(resolve => setTimeout(resolve, 130));
    assert.equal(values.length, 2);
});
test('terminal revokes an in-flight compression ready check', async () => {
    let value;
    const consumer = createMainChatStreamConsumer({ messageId: 'ready', context: {} }, {
        append() {}, onStreamContextGrowth(input) { value = input; },
    });
    consumer.consume({ type: 'chunk', text: 'partial' });
    await tick();
    assert.equal(value.isActive(), true);
    consumer.consume({ type: 'completed' });
    assert.equal(value.isActive(), false);
});
