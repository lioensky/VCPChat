import test from 'node:test';
import assert from 'node:assert/strict';
import { createMainChatStreamConsumer } from '../modules/renderer/mainChatStreamConsumer.js';
import { createToolBoundaryTracker } from '../modules/chat/toolBoundaryTracker.js';
import lanes from '../modules/services/chatStreamLane.js';

const batch = (id, body = '完成') => `<<<[VCP_TOOL_BATCH_START:${id}]>>>\n${body}\n<<<[VCP_TOOL_BATCH_END:${id}]>>>`;
const wrapped = id => `\n<<<[ROLE_DIVIDE_USER]>>>\n${batch(id)}\n<<<[END_ROLE_DIVIDE_USER]>>>`;
const call = { id: 'a', type: 'function', function: { name: 'vcptools', arguments: '{"tool_name":"A"}' } };

test('渲染端改用增量安全点后，通知的时机、位置和有效性与全文扫描相同；增量推进抛错时也相同', async context => {
    const warn = context.mock.method(console, 'warn', () => {});
    const START = '<<<[TOOL_REQUEST]>>>', END = '<<<[END_TOOL_REQUEST]>>>';
    const pieces = [batch('1'), batch('2', '```\n'), wrapped('3'), `${wrapped('4')}\n`, '[[VCP调用结果信息汇总:\nok\nVCP调用结果结束]]', '[[VCP调用结果信息汇总:',
        '```js\n', '\n```\n', '`', '\n', '正文。\n', `${START}\ntool_name:「始」A「末」\n${END}\n`, START, END, '<<<[', '尾巴', null, null];
    let state = 7;
    const int = n => (state = Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x9e3779b9 >>> 0) % n;
    let notified = 0, faults = 0;
    for (let round = 0; round < 1500; round++) {
        const events = Array.from({ length: 2 + int(9) }, () => pieces[int(pieces.length)]).flatMap(piece => {
            if (piece === null) return [{ type: 'hosted_tool_calls', tool_calls: [call] }];
            const size = [1, 7, 40, 999][int(4)];
            return piece.match(new RegExp(`[\\s\\S]{1,${size}}`, 'g')).map(text => ({ type: 'chunk', text }));
        });
        const run = async (streamFacts, fault = { left: -1 }) => {
            const seen = [], live = [];
            const consumer = createMainChatStreamConsumer({ messageId: 'm', context: {}, streamFacts }, { append() {},
                createBoundaryTracker: input => {
                    const step = run => {
                        if (fault.left-- !== 0) return run();
                        fault.hit = true;
                        if (fault.late) run();
                        throw new Error('注入');
                    };
                    const tracker = step(() => createToolBoundaryTracker(input));
                    return { append: text => step(() => tracker.append(text)), get boundary() { return step(() => tracker.boundary); } };
                },
                onToolReturnBoundary: value => { seen.push([value.text.length, value.isActive(), value.hasNewText()]); live.push(value); } });
            for (const event of events) {
                consumer.consume(event);
                if (event.text?.length !== 7) await new Promise(setImmediate); // 7 字一片的样本里，多片落在同一轮检查中
                seen.push(live.map(value => value.isActive()));
            }
            await new Promise(setImmediate);
            consumer.dispose();
            notified += live.length;
            return seen;
        };
        const old = await run(false);
        assert.deepEqual(await run(true), old, `round ${round} ${JSON.stringify(events)}`);
        const fault = { left: int(12), late: int(2) === 0 }, before = warn.mock.callCount();
        assert.deepEqual(await run(true, fault), old, `round ${round} ${JSON.stringify([fault, events])}`);
        assert.equal(warn.mock.callCount() - before, fault.hit ? 1 : 0);
        if (fault.hit) faults++;
    }
    assert.ok(faults > 300, `注入样本不足：${faults}`);
    assert.ok(notified > 500, `样本覆盖不足：${notified}`);
});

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
