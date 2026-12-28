import test from 'node:test';
import assert from 'node:assert/strict';
import { appendAssistantSegmentText, mayBecomeReceipt } from '../modules/chat/hostedToolHistory.js';

const call = Object.freeze({ tool_calls: [{ id: 'c1', function: { name: 'SciCalculator', arguments: '{}' } }] });
const stream = chunks => chunks.reduce((segments, chunk) => appendAssistantSegmentText(segments, chunk), [call]);
const pending = segments => mayBecomeReceipt(segments, segments.length - 1);

test('调用后的回执在封口前都算“可能是回执”，封口后归为回执段', () => {
    const receipt = ['\n<<<[ROLE_DIV', 'IDE_USER]>>>\n<<<[VCP_TOOL_BA', 'TCH_START:b1]>>>\nSciCalculator: 3337\n',
        '<<<[VCP_TOOL_BATCH_END:b1]>>>\n', '<<<[END_ROLE_DIVIDE_USER]>>>\n'];
    for (let i = 1; i < receipt.length; i++) assert.equal(pending(stream(receipt.slice(0, i))), true, `前 ${i} 片`);
    const sealed = stream(receipt);
    assert.equal(sealed[1].receipt, true);
    assert.equal(mayBecomeReceipt(sealed, 1), false);
});

test('调用后的正文、批次之外的文字和没有调用的段落照常显示', () => {
    assert.equal(pending(stream(['好的，结果是 3337。'])), false);
    assert.equal(pending(stream(['<<<[VCP_TOOL_BATCH_START:b1]>>>\nok\n<<<[VCP_TOOL_BATCH_END:b1]>>>\n后文'])), false);
    assert.equal(pending(appendAssistantSegmentText([], '<<<[VCP_TOOL_BATCH_START:b1]>>>')), false);
});
