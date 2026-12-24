import test from 'node:test';
import assert from 'node:assert/strict';
import lanes from '../modules/services/chatStreamLane.js';
import shadows from '../modules/services/streamFactsShadow.js';

const secret = '不可外泄的正文';
const batch = id => `<<<[VCP_TOOL_BATCH_START:${id}]>>>${secret}<<<[VCP_TOOL_BATCH_END:${id}]>>>`;
const wrapped = id => `\n<<<[ROLE_DIVIDE_USER]>>>\n${batch(id)}\n<<<[END_ROLE_DIVIDE_USER]>>>\n`;
const delta = (value, extra) => ({ choices: [{ index: 0, delta: value, ...extra }] });
const calls = id => delta({ tool_calls: [{ index: 0, id, type: 'function', function: { name: 'vcptools', arguments: JSON.stringify({ tool_name: 'A', q: secret }) } }] }, { finish_reason: 'tool_calls' });
const events = [
    `先看${secret}\n`, { vcp_fc_preview: { parts: [{ index: 0, name: 'vcptools', arguments: '{' }] } }, calls('a'), ...wrapped('1').match(/[\s\S]{1,9}/g),
    '<<<[TOOL_REQUEST]>>>\ntool_name:「始」F「末」,\ncontent:「始」```js\n「末」\n<<<[END_TOOL_REQUEST]>>>\n', batch('2'), '\n继续', calls('b'), wrapped('3'), '完成',
    { vcp_fc_preview: { parts: [{ index: 0, name: 'x', arguments: secret }] } },
];

function run(factsShadow, terminal = { type: 'end' }, chunks = events) {
    const sent = [];
    const lane = lanes.createDataLane({ id: 'm', operationId: 'op', key: 'k', scope: { itemId: 'a', topicId: 't' }, controller: new AbortController(), since: 1 }, {
        history: [{ id: 'u', role: 'user', content: '长'.repeat(400) }], config: { contextTokenLimit: 330 }, enabled: true, context: {},
        admission: { queuePreview: () => [] }, send: packet => sent.push(packet.decision), onDecision: () => false, factsShadow,
    });
    for (const chunk of chunks) lane.write(chunk, 4);
    const { terminalMessage } = lane.finish(terminal);
    return { decisions: sent.filter(Boolean), terminalMessage };
}

test('影子比对三类结果都一致，且不改变通道的决定和终稿', () => {
    for (const terminal of [{ type: 'end', usage: { prompt_tokens: 5 } }, { type: 'error', error: secret }, { type: 'end', cancelled: true }]) {
        const reports = [];
        const withShadow = run(report => reports.push(report), terminal);
        assert.deepEqual(withShadow, run(false, terminal));
        assert.ok(withShadow.decisions.length);
        assert.equal(reports.length, 1);
        const [report] = reports;
        assert.equal(report.diffCount, 0, JSON.stringify(report));
        assert.equal(report.failure, null);
        assert.ok(report.checks.boundary > 1 && report.checks.tokens > 0 && report.checks.terminal === 1, JSON.stringify(report.checks));
    }
});

test('差异只记录偏移和字段名，不带正文；数量有上限；影子出错不外抛', () => {
    let report;
    const shadow = shadows.createStreamFactsShadow({ operationId: 'op', baseTokens: 0, report: value => { report = value; } });
    shadow.push(secret);
    for (let index = 0; index < 50; index++) shadow.boundary(9);
    shadow.finish({ kind: 'completed' }, { fullResponse: `${secret}被改`, error: '', streamOperationId: 'op', usage: undefined });
    assert.equal(report.diffCount, 51);
    assert.equal(report.diffs.length, 20);
    assert.ok(!JSON.stringify(report).includes('不可外泄'));
    const one = shadows.createStreamFactsShadow({ operationId: 'op', report: value => { report = value; } });
    one.push(secret);
    one.finish({ kind: 'failed', error: secret }, { fullResponse: secret, error: secret });
    assert.deepEqual(report.diffs[0].shadow, ['fullResponse', 'streamOperationId']);
    assert.ok(!JSON.stringify(report).includes('不可外泄'));
    const broken = shadows.createStreamFactsShadow({ operationId: 'op', report: value => { report = value; throw new Error('日志不可写'); } });
    broken.push({ get choices() { throw new RangeError(secret); } });
    broken.push('后续');
    broken.finish({ kind: 'completed' }, {});
    assert.equal(report.failure, 'RangeError');
});
