import test from 'node:test';
import assert from 'node:assert/strict';
import { createMainChatStreamConsumer } from '../modules/renderer/mainChatStreamConsumer.js';
import lanes from '../modules/services/chatStreamLane.js';

const batch = (id, body = '完成') => `<<<[VCP_TOOL_BATCH_START:${id}]>>>\n${body}\n<<<[VCP_TOOL_BATCH_END:${id}]>>>`;
const wrapped = id => `\n<<<[ROLE_DIVIDE_USER]>>>\n${batch(id)}\n<<<[END_ROLE_DIVIDE_USER]>>>`;
const call = { id: 'a', type: 'function', function: { name: 'vcptools', arguments: '{"tool_name":"A"}' } };

test('Main 与渲染端的安全点相同：不早于最近一个结构化回执', async () => {
    // 普通回执、未闭合代码块和结构化调用同片到达；随后的结构化回执落在代码块里。
    const calls = delta => ({ choices: [{ index: 0, delta: { ...delta, tool_calls: [{ index: 0, ...call }] }, finish_reason: 'tool_calls' }] });
    const chunks = [calls({ content: `${batch('0')}\n\`\`\`\n未闭合\n` }), `${wrapped('1')}\n`];
    const run = async parts => {
        const consumerSeen = [], laneSeen = [];
        const consumer = createMainChatStreamConsumer({ messageId: 'm', context: {} }, { append() {}, onToolReturnBoundary: value => { consumerSeen.push(value.text.length); } });
        const lane = lanes.createDataLane({ id: 'm', operationId: 'op', key: 'k', scope: { itemId: 'a', topicId: 't' }, controller: new AbortController(), since: 1 }, {
            history: [{ id: 'u', role: 'user', content: '长'.repeat(500) }], config: { contextTokenLimit: 100 }, enabled: true, context: {},
            admission: { queuePreview: () => [] }, send: packet => { if (packet.decision) laneSeen.push(packet.decision.boundary); }, onDecision: () => false,
        });
        for (const chunk of parts) {
            for (const value of consumer.normalizeChunks(chunk)) {
                consumer.consume(typeof value === 'string' ? { type: 'chunk', text: value } : { type: 'hosted_tool_calls', tool_calls: value.vcpHostedToolCalls });
            }
            lane.write(chunk, 1);
            await new Promise(setImmediate);
        }
        consumer.dispose(); lane.close();
        return [consumerSeen.length, laneSeen];
    };
    assert.deepEqual(await run(chunks), [0, []]);
    assert.deepEqual(await run([calls({}), `${wrapped('1')}\n`]), [1, ['\n<<<[ROLE_DIVIDE_USER]>>>\n'.length + batch('1').length]]);
});
