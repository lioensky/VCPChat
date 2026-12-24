import test from 'node:test';
import assert from 'node:assert/strict';
import { createContextLedger } from '../modules/chat/contextLedger.js';
import { createStreamFacts } from '../modules/chat/streamFacts.js';
import { estimateHistoryPrefixTokens, measureContextTokens } from '../modules/chat/contextCompactionService.js';

const checkpoint = { id: 'cp', role: 'user', content: '', contextCompaction: { kind: 'vchat-context-checkpoint', version: 1, checkpoint: '此前的工作摘要' } };
const plain = [
    { id: '1', role: 'user', content: '帮我看一下 README' },
    { id: '2', role: 'assistant', content: '好的', assistantSegments: [{ content: '好的' }, { tool_calls: [{ id: 'a', type: 'function', function: { name: 'vcptools', arguments: '{}' } }] }] },
    { id: '3', role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url' }], attachments: [{ name: 'a.txt', extractedText: '附件正文' }] },
];
const usage = (inputTokens, prefixEstimate) => ({ id: 'u', role: 'assistant', content: '上一轮', contextUsage: { inputTokens, ...(prefixEstimate === undefined ? {} : { prefixEstimate }) } });
const HISTORIES = {
    空: [], 普通: plain, 压缩点: [...plain, checkpoint, plain[0]], 思考占位: [...plain, { id: 't', role: 'assistant', isThinking: true, content: '思考中' }],
    用量锚点: [...plain, usage(9000, 40), plain[0]], 用量低于估算: [...plain, usage(20, 900), plain[0]], 锚点无前缀: [...plain, usage(9000)],
};
const chunks = [
    '先看', '一下 😀', '\n',
    ...['{"tool_name":"搜', '索","q":"\ud83d', '\ude00\\n引号\\"', ' "}'].map((text, order) => ({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...(order ? {} : { id: 'c1', type: 'function' }), function: { ...(order ? {} : { name: 'vcptools' }), arguments: text } }] } }] })),
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    '<<<[VCP_TOOL_BATCH_START:1]>>>\n结果\n', '<<<[VCP_TOOL_BATCH_END:1]>>>', '\n完成',
    { choices: [{ index: 0, message: { tool_calls: [0, 1].map(index => ({ id: `d${index}`, type: 'function', function: { name: 'vcptools', arguments: '{"tool_name":"B"}' } })) } }] },
    '<<<[VCP_TOOL_BATCH_START:2]>>>x<<<[VCP_TOOL_BATCH_END:2]>>>\n',
];

test('逐片增量估算等于现有权威计数，历史只计一次', () => {
    for (const [name, history] of Object.entries(HISTORIES)) {
        let measured = 0;
        const ledger = createContextLedger({ measure: (...args) => { measured++; return measureContextTokens(...args); } });
        const input = { history, historyVersion: 1, systemPrompt: '你是助手', configVersion: 1, model: 'm' };
        const facts = createStreamFacts();
        for (const chunk of chunks) {
            facts.push(chunk);
            ledger.open(input);
            // 生成途中（含未收完的调用）的口径由 stream-facts 测试逐片核对；这里核对安全点。
            if (facts.boundary) {
                const reply = { role: 'assistant', content: facts.text, tool_calls: facts.assistantSegments?.flatMap(item => item.tool_calls ?? []) };
                assert.deepEqual(ledger.estimate(facts), measureContextTokens([...history, reply], input.systemPrompt), name);
            }
        }
        assert.equal(measured, 1, name);
        facts.finish({ kind: 'completed' });
        const stored = { role: 'assistant', content: facts.text, assistantSegments: facts.assistantSegments };
        const review = ledger.verify({ history: [...history, stored], systemPrompt: input.systemPrompt }, facts.tokens.stored);
        assert.equal(review.ok, true, `${name} ${JSON.stringify(review)}`);
        for (let index = 0; index <= history.length; index++) {
            assert.equal(ledger.prefixEstimate(input, index), estimateHistoryPrefixTokens(history, index), `${name} ${index}`);
        }
    }
});

test('历史版本、提示词、配置或模型变化都使账本重算；没有版本号就不缓存', () => {
    let measured = 0;
    const ledger = createContextLedger({ measure: (...args) => { measured++; return measureContextTokens(...args); } });
    const input = { history: plain, historyVersion: 1, systemPrompt: 'a', configVersion: 1, model: 'm' };
    ledger.open(input); ledger.open({ ...input });
    assert.equal(measured, 1);
    let expected = 1;
    for (const change of [{ historyVersion: 2 }, { systemPrompt: 'b' }, { configVersion: 2 }, { model: 'n' }]) {
        ledger.open({ ...input, ...change });
        assert.equal(measured, ++expected, Object.keys(change)[0]);
        ledger.open(input);
        expected++;
    }
    ledger.open({ ...input, historyVersion: undefined }); ledger.open({ ...input, historyVersion: undefined });
    assert.equal(measured, expected + 2);
});

test('版本没变但历史被改过：安全点复核发现，账本作废', () => {
    const ledger = createContextLedger();
    const history = plain.map(message => ({ ...message }));
    ledger.open({ history, historyVersion: 1 });
    history[0].content = '被就地改长了'.repeat(20);
    const review = ledger.verify({ history }, 0);
    assert.equal(review.ok, false);
    assert.equal(review.measured.total, measureContextTokens(history).total);
    assert.throws(() => ledger.estimate({ tokens: { live: 0 } }), /not open/);
});
