import test from 'node:test';
import assert from 'node:assert/strict';
import {
    formatDuration, finishReasonLabel, effectiveFinishReason, sourceLabel, extractToolCalls, expandMessage, buildOutputRows, buildTimeline,
    summarizeRecords, buildSearchIndex, findTextMatches, normalizeQuery, messagePreview, messageContent, toolHasError, toolMetadata,
    inputRowKey, outputRowKey
} from '../modules/ui-system/side-pane/modelTrajectoryModel.js';

const REQ = (name, body = '') => `<<<[TOOL_REQUEST]>>>\ntool_name:「始」${name}「末」,\n${body}\n<<<[END_TOOL_REQUEST]>>>`;
const RES = (name, status, content) => `[[VCP调用结果信息汇总:- 工具名称: ${name}\n- 执行状态: ${status}\n- 返回内容: ${content}VCP调用结果结束]]`;
const msg = (role, text) => ({ role, parts: [{ kind: 'text', text }] });
const record = (id, messages, response = null, extra = {}) => ({ id, requestId: id, startedAt: 1000, durationMs: 1500, source: { kind: 'main' }, model: { modelId: 'm1' }, request: { messages }, response, ...extra });

test('duration and labels follow the trajectory formatting', () => {
    assert.equal(formatDuration(850), '850ms');
    assert.equal(formatDuration(8540), '8.54s');
    assert.equal(formatDuration(12340), '12.3s');
    assert.equal(formatDuration(undefined), '—');
    assert.equal(finishReasonLabel('tool_calls'), '工具调用');
    assert.equal(finishReasonLabel('length'), '达到长度限制');
    assert.equal(finishReasonLabel('weird'), 'weird');
    assert.equal(sourceLabel({ kind: 'title' }), '标题生成');
    assert.equal(sourceLabel(undefined), '主会话');
});

test('TOOL_REQUEST blocks in assistant text become tool calls and are removed from the prose', () => {
    const { text, toolCalls } = extractToolCalls(`先看看。\n${REQ('FileOperator', 'command:「始」ReadFile「末」,\nfilePath:「始」C:/a.txt「末」')}\n稍等。`);
    assert.equal(toolCalls.length, 1);
    assert.equal(toolCalls[0].toolName, 'FileOperator');
    assert.match(toolCalls[0].input, /command: ReadFile/);
    assert.match(toolCalls[0].input, /filePath: C:\/a\.txt/);
    assert.ok(!toolCalls[0].input.includes('tool_name'));
    assert.equal(text, '先看看。\n\n稍等。'.replace('\n\n', '\n\n'));
    assert.deepEqual(extractToolCalls('没有工具'), { text: '没有工具', toolCalls: [] });
});

test('VCP result blocks inside a user message become separate tool messages, failures are errors', () => {
    const expanded = expandMessage(msg('user', `${RES('FileOperator', 'success', '内容A')}\n${RES('DailyNote', 'error', 'boom')}\n谢谢`));
    assert.deepEqual(expanded.map(m => m.role), ['tool', 'tool', 'user']);
    assert.equal(toolMetadata(expanded[0]).names, 'FileOperator');
    assert.equal(toolHasError(expanded[0]), false);
    assert.equal(toolHasError(expanded[1]), true);
    assert.match(messageContent(expanded[1]), /boom/);
    assert.match(messagePreview(expanded[0]), /内容A/);
    assert.equal(expandMessage(msg('user', '普通消息')).length, 1);
    assert.deepEqual(expandMessage(null), []);
});

test('output rows: reasoning, prose, and tool calls from both OpenAI tool_calls and request blocks', () => {
    const rows = buildOutputRows({
        reasoningText: '想想', text: `好的\n${REQ('A', 'x:「始」1「末」')}`,
        toolCalls: [{ kind: 'tool-call', toolCallId: 'call_9', toolName: 'native', input: { q: 1 } }]
    });
    assert.deepEqual(rows.map(r => r.key), ['reasoning', 'message', 'tool-call:0', 'tool-call:1']);
    assert.equal(rows[0].visualRole, 'reasoning');
    assert.equal(rows[2].visualRole, 'tool-call');
    assert.equal(toolMetadata(rows[2].message).ids, '9');
    assert.deepEqual(buildOutputRows(null), []);
});

test('timeline shows the full context first, then only new non-assistant messages; title calls stay whole', () => {
    const first = record('r1', [msg('system', 'sys'), msg('user', 'hi')]);
    const second = record('r2', [msg('system', 'sys'), msg('user', 'hi'), msg('assistant', '好'), msg('user', `${RES('T', 'success', 'ok')}`)]);
    const title = record('r3', [msg('user', '总结标题')], null, { source: { kind: 'title' } });
    const third = record('r4', [msg('system', 'sys'), msg('user', 'hi'), msg('assistant', '好'), msg('user', 'x'), msg('assistant', 'y'), msg('user', 'next')]);
    const items = buildTimeline([first, second, title, third]);
    assert.equal(items[0].inputMessages.length, 2);
    assert.deepEqual(items[1].inputMessages.map(m => m.role), ['tool']);
    assert.equal(items[2].inputMessages.length, 1, 'title prompt is never hidden');
    assert.deepEqual(items[3].inputMessages.map(m => m.role), ['user'], 'delta continues across the title call, assistants dropped');
    assert.equal(buildTimeline([first, record('r5', [msg('user', 'same')])])[1].inputMessages.length, 1, 'shrunk history falls back to full');
    assert.equal(buildTimeline([first, record('r6', first.request.messages)])[1].inputMessages.length, 0, 'same length: nothing new');
    assert.deepEqual(buildTimeline([]), []);
});

test('summary adds tokens, flags estimates and lists models once', () => {
    const summary = summarizeRecords([
        record('a', [], { usage: { totalTokens: 100 } }), record('b', [], { usage: { totalTokens: 50, estimated: true } }),
        record('c', [], null, { model: { modelId: 'm2' } }), record('d', [])
    ]);
    assert.deepEqual(summary, { totalTokens: 150, estimated: true, models: ['m1', 'm2'] });
});

test('search folds whitespace and case, maps back to source offsets, and reaches tool names', () => {
    assert.equal(normalizeQuery('  Hello   World '), 'hello world');
    assert.deepEqual(findTextMatches('say  HELLO\n world, hello world', 'hello world'), [{ sourceStart: 5, sourceEnd: 17 }, { sourceStart: 19, sourceEnd: 30 }]);
    assert.deepEqual(findTextMatches('abc', ''), []);
    const items = buildTimeline([
        record('r1', [msg('user', 'find the NEEDLE here')], { text: `ok\n${REQ('FileOperator', 'k:「始」another needle「末」')}`, toolCalls: [] })
    ]);
    const index = buildSearchIndex(items, 'needle');
    assert.equal(index.matches.length, 2);
    assert.equal(index.matches[0].expansionKey, inputRowKey(items[0], 0));
    assert.equal(index.matches[1].expansionKey, outputRowKey(items[0], items[0].outputRows[1]));
    assert.equal(buildSearchIndex(items, 'fileoperator').matches[0].field, 'tool-name');
    assert.deepEqual(buildSearchIndex(items, '   ').matches, []);
});

test('a VCP server error relayed as a normal stream is not reported as a clean finish', () => {
    // 真实记录：上游连不上时服务器返回 200，正文是 [ERROR] 文本，finish_reason 仍是 stop
    const relayed = { finishReason: 'stop', text: '[ERROR] 代理服务器在连接上游API时失败: Fetch failed after all retries.' };
    assert.equal(effectiveFinishReason(relayed), 'error');
    assert.equal(finishReasonLabel(effectiveFinishReason(relayed)), '服务端报错');
    assert.equal(effectiveFinishReason({ finishReason: 'stop', text: '你好 [ERROR] 只是正文里提到' }), 'stop');
    assert.equal(effectiveFinishReason({ finishReason: 'length', text: '[ERROR] x' }), 'length');
    assert.equal(effectiveFinishReason(undefined), undefined);
});

test('hosted FC replay placeholders from previous turn are filtered out of next turn inputs and batch receipts split cleanly in outputs', () => {
    const toolCallMsg = (id, name = 'vcptools') => ({
        role: 'assistant',
        parts: [{ kind: 'tool-call', toolCallId: id, toolName: name, input: '{"command":"ls"}' }]
    });
    const hostedToolResult = id => ({
        role: 'tool',
        parts: [{ kind: 'tool-result', toolCallId: id, output: '原始结果保留上下文摘要' }]
    });
    const receiptUser = id => msg('user', `\n<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:${id}]>>>\n[本轮工具调用摘要:]\nDemo 成功。\n[本轮工具调用摘要结束]\n<<<[VCP_TOOL_BATCH_END:${id}]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n`);

    const r1 = record('r1', [msg('system', 'sys'), msg('user', '第一问')], {
        text: `\n<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b1]>>>\n[本轮工具调用摘要:]\nDemo 成功。\n[本轮工具调用摘要结束]\n<<<[VCP_TOOL_BATCH_END:b1]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n第一轮答复`,
        toolCalls: [{ kind: 'tool-call', toolCallId: 'c1', toolName: 'vcptools', input: '{"a":1}' }]
    });
    const r2 = record('r2', [
        msg('system', 'sys'),
        msg('user', '第一问'),
        toolCallMsg('c1'),
        hostedToolResult('c1'),
        receiptUser('b1'),
        msg('assistant', '第一轮答复'),
        msg('user', '第二问')
    ]);
    // 非托管的客户端工具回执（真实结果，不是占位符）仍必须保留在下一轮输入区
    const r3 = record('r3', [
        msg('system', 'sys'),
        msg('user', '第一问'),
        toolCallMsg('c1'),
        hostedToolResult('c1'),
        receiptUser('b1'),
        msg('assistant', '第一轮答复'),
        msg('user', '第二问'),
        toolCallMsg('c2', 'weather'),
        { role: 'tool', parts: [{ kind: 'tool-result', toolCallId: 'c2', output: '{"temp":22}' }] }
    ]);

    const items = buildTimeline([r1, r2, r3]);
    assert.deepEqual(items[0].outputRows.map(r => [r.visualRole, r.key]), [
        ['tool-call', 'tool-call:0'],
        ['tool-result', 'tool-result:0'],
        ['assistant', 'message']
    ]);
    assert.equal(items[0].outputRows[2].message.parts[0].text, '第一轮答复');
    assert.deepEqual(items[1].inputMessages.map(m => [m.role, messagePreview(m)]), [
        ['user', '第二问']
    ]);
    assert.deepEqual(items[2].inputMessages.map(m => [m.role, messagePreview(m)]), [
        ['tool', '{"temp":22}']
    ]);

    const withPreProse = buildOutputRows({
        reasoningText: '先想一下',
        text: `我先查查\n<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b2]>>>\n[本轮工具调用摘要:]\nok\n<<<[VCP_TOOL_BATCH_END:b2]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n查完了`,
        toolCalls: [{ kind: 'tool-call', toolCallId: 'c3', toolName: 'vcptools', input: '{}' }]
    });
    assert.deepEqual(withPreProse.map(r => [r.visualRole, r.key, messagePreview(r.message)]), [
        ['reasoning', 'reasoning', '先想一下'],
        ['assistant', 'message', '我先查查'],
        ['tool-call', 'tool-call:0', '{}'],
        ['tool-result', 'tool-result:0', '[本轮工具调用摘要:] ok'],
        ['assistant', 'message:1', '查完了']
    ]);

    const interleaved = buildOutputRows({
        reasoningText: '总思考',
        text: [
            '开场说明',
            '<<<[ROLE_DIVIDE_USER]>>>',
            '<<<[VCP_TOOL_BATCH_START:b0]>>>',
            '结果0',
            '<<<[VCP_TOOL_BATCH_END:b0]>>>',
            '<<<[END_ROLE_DIVIDE_USER]>>>',
            '中间分析',
            '<<<[ROLE_DIVIDE_USER]>>>',
            '<<<[VCP_TOOL_BATCH_START:b1]>>>',
            '结果1',
            '<<<[VCP_TOOL_BATCH_END:b1]>>>',
            '<<<[END_ROLE_DIVIDE_USER]>>>',
            '最终答复'
        ].join('\n'),
        toolCalls: [
            { kind: 'tool-call', toolCallId: 'c1', toolName: 'vcptools', input: '{"r":1,"i":1}' },
            { kind: 'tool-call', toolCallId: 'c2', toolName: 'vcptools', input: '{"r":1,"i":2}' },
            { kind: 'tool-call', toolCallId: 'c3', toolName: 'vcptools', input: '{"r":2}' },
            { kind: 'tool-call', toolCallId: 'c4', toolName: 'vcptools', input: '{"r":3,"streaming":true}' }
        ],
        toolCallBatchIndices: [0, 0, 1, 2],
        batchUsages: [
            { inputTokens: 1000, outputTokens: 20, totalTokens: 1020, cachedInputTokens: 800 },
            { inputTokens: 1400, outputTokens: 30, totalTokens: 1430, cachedInputTokens: 1100 }
        ],
        usage: {
            inputTokens: 4000,
            outputTokens: 90,
            totalTokens: 4090,
            cachedInputTokens: 3100,
            rounds: 3,
            lastRound: { inputTokens: 1600, outputTokens: 40, totalTokens: 1640, cachedInputTokens: 1200 }
        }
    });
    assert.deepEqual(interleaved.map(r => [r.visualRole, r.key, messagePreview(r.message), r.roundNumber ?? null, r.roundUsage?.inputTokens ?? null]), [
        ['reasoning', 'reasoning', '总思考', null, null],
        ['assistant', 'message', '开场说明', null, null],
        ['tool-call', 'tool-call:0', '{"r":1,"i":1}', null, null],
        ['tool-call', 'tool-call:1', '{"r":1,"i":2}', null, null],
        ['tool-result', 'tool-result:0', '结果0', 1, 1000],
        ['assistant', 'message:1', '中间分析', null, null],
        ['tool-call', 'tool-call:2', '{"r":2}', null, null],
        ['tool-result', 'tool-result:1', '结果1', 2, 1400],
        ['tool-call', 'tool-call:3', '{"r":3,"streaming":true}', null, null],
        ['assistant', 'message:2', '最终答复', 3, 1600]
    ]);

    // 末轮仍在流式或中断未返回 usage（trailingRoundUsage: null）时，Round 3 不得借用 Round 2 的 lastRound
    const streamingThird = buildOutputRows({
        text: [
            '<<<[ROLE_DIVIDE_USER]>>>',
            '<<<[VCP_TOOL_BATCH_START:b0]>>>',
            '结果0',
            '<<<[VCP_TOOL_BATCH_END:b0]>>>',
            '<<<[END_ROLE_DIVIDE_USER]>>>',
            '<<<[ROLE_DIVIDE_USER]>>>',
            '<<<[VCP_TOOL_BATCH_START:b1]>>>',
            '结果1',
            '<<<[VCP_TOOL_BATCH_END:b1]>>>',
            '<<<[END_ROLE_DIVIDE_USER]>>>',
            '正在输出第三轮正文'
        ].join('\n'),
        toolCalls: [
            { kind: 'tool-call', toolCallId: 'c1', toolName: 'vcptools', input: '{"r":1}' },
            { kind: 'tool-call', toolCallId: 'c2', toolName: 'vcptools', input: '{"r":2}' }
        ],
        toolCallBatchIndices: [0, 1],
        batchUsages: [
            { inputTokens: 1000, outputTokens: 20, totalTokens: 1020 },
            { inputTokens: 1400, outputTokens: 30, totalTokens: 1430 }
        ],
        trailingRoundUsage: null,
        usage: {
            inputTokens: 2400,
            outputTokens: 50,
            totalTokens: 2450,
            rounds: 2,
            lastRound: { inputTokens: 1400, outputTokens: 30, totalTokens: 1430 }
        }
    });
    const round3Row = streamingThird.find(r => r.subRound?.index === 3);
    assert.equal(round3Row.subRound.usage, null);
    assert.equal(round3Row.roundUsage, undefined);
});

test('buildOutputRows slices reasoningText into matching subRounds via reasoningBatchBreaks and keeps legacy top-level fallback', () => {
    const segmented = buildOutputRows({
        reasoningText: '第一轮先查源码第二轮无思考不切这里第三轮给出结论',
        reasoningBatchBreaks: [7, 7],
        text: [
            '<<<[ROLE_DIVIDE_USER]>>>',
            '<<<[VCP_TOOL_BATCH_START:b0]>>>',
            '结果1',
            '<<<[VCP_TOOL_BATCH_END:b0]>>>',
            '<<<[END_ROLE_DIVIDE_USER]>>>',
            '<<<[ROLE_DIVIDE_USER]>>>',
            '<<<[VCP_TOOL_BATCH_START:b1]>>>',
            '结果2',
            '<<<[VCP_TOOL_BATCH_END:b1]>>>',
            '<<<[END_ROLE_DIVIDE_USER]>>>',
            '答复完毕'
        ].join('\n'),
        toolCalls: [
            { kind: 'tool-call', toolCallId: 'c1', toolName: 'vcptools', input: '{"r":1}' },
            { kind: 'tool-call', toolCallId: 'c2', toolName: 'vcptools', input: '{"r":2}' }
        ],
        toolCallBatchIndices: [0, 1]
    });

    assert.deepEqual(segmented.map(r => [r.visualRole, r.key, r.subRound?.index ?? null, r.message.parts[0].text ?? null]), [
        ['reasoning', 'reasoning', 1, '第一轮先查源码'],
        ['tool-call', 'tool-call:0', 1, null],
        ['tool-result', 'tool-result:0', 1, null],
        ['tool-call', 'tool-call:1', 2, null],
        ['tool-result', 'tool-result:1', 2, null],
        ['reasoning', 'reasoning:1', 3, '第二轮无思考不切这里第三轮给出结论'],
        ['assistant', 'message', 3, '答复完毕']
    ]);

    // 无 reasoningBatchBreaks 的老记录仍将整块思考置顶且不挂 subRound
    const legacy = buildOutputRows({
        reasoningText: '老记录完整思考',
        text: '<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b0]>>>\n结果\n<<<[VCP_TOOL_BATCH_END:b0]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n完成',
        toolCalls: [{ kind: 'tool-call', toolCallId: 'c1', toolName: 'vcptools', input: '{}' }],
        toolCallBatchIndices: [0]
    });
    assert.equal(legacy[0].visualRole, 'reasoning');
    assert.equal(legacy[0].subRound, undefined);
    assert.equal(legacy[0].message.parts[0].text, '老记录完整思考');

    // 第 1 轮工具输出含未闭合 ``` 围栏时，不得把第 2 轮误判为围栏内示例
    const fencedOutput = buildOutputRows({
        reasoningText: 'R1R2R3',
        reasoningBatchBreaks: [2, 4],
        text: [
            '<<<[ROLE_DIVIDE_USER]>>>',
            '<<<[VCP_TOOL_BATCH_START:b0]>>>',
            '```markdown\n未闭合代码块示例',
            '<<<[VCP_TOOL_BATCH_END:b0]>>>',
            '<<<[END_ROLE_DIVIDE_USER]>>>',
            '<<<[ROLE_DIVIDE_USER]>>>',
            '<<<[VCP_TOOL_BATCH_START:b1]>>>',
            '第二轮输出',
            '<<<[VCP_TOOL_BATCH_END:b1]>>>',
            '<<<[END_ROLE_DIVIDE_USER]>>>',
            '结束'
        ].join('\n'),
        toolCalls: [
            { kind: 'tool-call', toolCallId: 'c1', toolName: 'vcptools', input: '{}' },
            { kind: 'tool-call', toolCallId: 'c2', toolName: 'vcptools', input: '{}' }
        ],
        toolCallBatchIndices: [0, 1]
    });
    assert.deepEqual(
        fencedOutput.filter(r => r.visualRole === 'reasoning').map(r => [r.subRound?.index, r.message.parts[0].text]),
        [[1, 'R1'], [2, 'R2'], [3, 'R3']]
    );

    // 导语围栏代码块里若带未闭合的字面批次示例，不得截断后续真实托管批次
    const unclosedExampleBeforeReal = buildOutputRows({
        reasoningText: 'R1R2',
        reasoningBatchBreaks: [2],
        text: [
            '示例：\n```text\n<<<[VCP_TOOL_BATCH_START:demo]>>>\n```',
            '<<<[ROLE_DIVIDE_USER]>>>',
            '<<<[VCP_TOOL_BATCH_START:b0]>>>',
            '真实结果',
            '<<<[VCP_TOOL_BATCH_END:b0]>>>',
            '<<<[END_ROLE_DIVIDE_USER]>>>',
            '真实答复'
        ].join('\n'),
        toolCalls: [{ kind: 'tool-call', toolCallId: 'c1', toolName: 'vcptools', input: '{}' }],
        toolCallBatchIndices: [0]
    });
    assert.deepEqual(
        unclosedExampleBeforeReal.filter(r => r.visualRole === 'reasoning').map(r => [r.subRound?.index, r.message.parts[0].text]),
        [[1, 'R1'], [2, 'R2']]
    );
    assert.equal(unclosedExampleBeforeReal.some(r => r.visualRole === 'tool-result' && r.subRound?.index === 1), true);
});

test('buildOutputRows computes per-row timestamps and subRound durations from timings and ISO batch ids with safe clamping', () => {
    const withTimings = buildOutputRows({
        reasoningText: 'R1思考R2思考',
        reasoningBatchBreaks: [4],
        text: [
            '<<<[ROLE_DIVIDE_USER]>>>',
            '<<<[VCP_TOOL_BATCH_START:2026-12-16T09:00:05.000+08:00]>>>',
            '结果1',
            '<<<[VCP_TOOL_BATCH_END:2026-12-16T09:00:05.000+08:00]>>>',
            '<<<[END_ROLE_DIVIDE_USER]>>>',
            '最终答复'
        ].join('\n'),
        toolCalls: [{ kind: 'tool-call', toolCallId: 'c1', toolName: 'vcptools', input: '{}' }],
        toolCallBatchIndices: [0],
        timings: {
            roundStarts: [1000, 5200],
            batchReceived: [5200],
            reasoningStarts: [2100, 6100],
            proseStarts: [null, 7500],
            toolCallStarts: [2400]
        }
    }, { startedAt: 1000, endedAt: 9000 });

    assert.deepEqual(withTimings.map(r => [r.visualRole, r.timestamp, r.subRound.startedAt, r.subRound.endedAt, r.subRound.durationMs]), [
        ['reasoning', 2100, 1000, 5200, 4200],
        ['tool-call', 2400, 1000, 5200, 4200],
        ['tool-result', 5200, 1000, 5200, 4200],
        ['reasoning', 6100, 5200, 9000, 3800],
        ['assistant', 7500, 5200, 9000, 3800]
    ]);

    const b0 = Date.parse('2026-12-16T09:00:00.800+08:00');
    const b1 = Date.parse('2026-12-16T09:00:03.500+08:00');
    const legacyIso = buildOutputRows({
        text: [
            '先看下文件',
            '<<<[ROLE_DIVIDE_USER]>>>',
            '<<<[VCP_TOOL_BATCH_START:2026-12-16T09:00:00.800+08:00]>>>',
            'ok0',
            '<<<[VCP_TOOL_BATCH_END:2026-12-16T09:00:00.800+08:00]>>>',
            '<<<[END_ROLE_DIVIDE_USER]>>>',
            '<<<[ROLE_DIVIDE_USER]>>>',
            '<<<[VCP_TOOL_BATCH_START:2026-12-16T09:00:03.500+08:00]>>>',
            'ok1',
            '<<<[VCP_TOOL_BATCH_END:2026-12-16T09:00:03.500+08:00]>>>',
            '<<<[END_ROLE_DIVIDE_USER]>>>',
            '完成'
        ].join('\n'),
        toolCalls: [
            { kind: 'tool-call', toolCallId: 'c1', toolName: 'vcptools', input: '{}' },
            { kind: 'tool-call', toolCallId: 'c2', toolName: 'vcptools', input: '{}' }
        ],
        toolCallBatchIndices: [0, 1]
    }, { startedAt: b0 + 200, endedAt: b1 + 1000 });
    assert.equal(legacyIso.find(r => r.subRound?.index === 1).subRound.durationMs, 0);
    assert.equal(legacyIso.find(r => r.subRound?.index === 2).subRound.durationMs, 2700);
    assert.equal(legacyIso.find(r => r.subRound?.index === 3).subRound.durationMs, 1000);
    assert.equal(legacyIso.find(r => r.key === 'message' && !r.subRound).timestamp, b0 + 200);
});

test('buildTimeline item keys remain stable when older records roll off a sliding window', () => {
    const records = [
        { id: 'call_a', requestId: 'req_1', request: { messages: [msg('user', 'q1')] }, response: { text: 'a1' } },
        { id: 'call_b', requestId: 'req_2', request: { messages: [msg('user', 'q2')] }, response: { text: 'a2' } },
        { id: 'call_c', requestId: 'req_3', request: { messages: [msg('user', 'q3')] }, response: { text: 'a3' } }
    ];
    const full = buildTimeline(records);
    const shifted = buildTimeline(records.slice(1));
    assert.deepEqual(shifted.map(item => item.key), full.slice(1).map(item => item.key));
});

test('buildOutputRows preserves TOOL_REQUEST samples inside hosted tool batches while extracting outside requests', () => {
    const sampleBlock = '<<<[TOOL_REQUEST]>>>\ntool_name:「始」DocSample「末」\n<<<[END_TOOL_REQUEST]>>>';
    const outsideBlock = '<<<[TOOL_REQUEST]>>>\ntool_name:「始」RealTool「末」\n<<<[END_TOOL_REQUEST]>>>';
    const rows = buildOutputRows({
        text: [
            '<<<[ROLE_DIVIDE_USER]>>>',
            '<<<[VCP_TOOL_BATCH_START:b0]>>>',
            `文档内容含示例：\n${sampleBlock}`,
            '<<<[VCP_TOOL_BATCH_END:b0]>>>',
            '<<<[END_ROLE_DIVIDE_USER]>>>',
            `真正发起：\n${outsideBlock}`
        ].join('\n'),
        toolCalls: [{ kind: 'tool-call', toolCallId: 'fc_1', toolName: 'DocTool', input: '{}' }],
        toolCallBatchIndices: [0],
        finishReason: 'stop'
    });
    const flatRows = rows.flatMap(r => (r.kind === 'subround' ? r.rows : [r]));
    const resultRow = flatRows.find(r => r.visualRole === 'tool-result');
    assert.ok(resultRow);
    const resultText = resultRow.message.parts.map(p => (typeof p.output === 'string' ? p.output : (p.text || ''))).join('\n');
    assert.ok(resultText.includes('DocSample'), 'batch result must keep example TOOL_REQUEST intact');
    const toolCallNames = flatRows.filter(r => r.visualRole === 'tool-call').map(r => r.message.parts[0].toolName);
    assert.deepEqual(toolCallNames, ['DocTool', 'RealTool']);
});

test('buildOutputRows splits multi-tool hosted summaries, pairs tool-calls despite archery/truncation, and indexes tcrId', () => {
    const rows = buildOutputRows({
        text: [
            '<<<[ROLE_DIVIDE_USER]>>>',
            '<<<[VCP_TOOL_BATCH_START:b0]>>>',
            '[本轮工具调用摘要:]',
            'FileOperator 调用成功 (记录ID: tcr-100)；LinuxShellExecutor 调用失败 (记录ID: tcr-101)；ToolCallRecordQuery 调用成功。',
            '[本轮工具调用摘要结束]',
            '<<<[VCP_TOOL_BATCH_END:b0]>>>',
            '<<<[END_ROLE_DIVIDE_USER]>>>',
            '收尾文本'
        ].join('\n'),
        toolCalls: [
            { kind: 'tool-call', toolCallId: 'call_arch', toolName: 'vcptools', input: '{"tool_name":"FileOperator","archery":"no_reply"}' },
            { kind: 'tool-call', toolCallId: 'call_fo', toolName: 'vcptools', input: '{"tool_name":"FileOperator","content":"截断半成品...' },
            { kind: 'tool-call', toolCallId: 'call_sh', toolName: 'vcptools', input: '{"tool_name":"LinuxShellExecutor"}' },
            { kind: 'tool-call', toolCallId: 'call_q', toolName: 'vcptools', input: '{"tool_name":"ToolCallRecordQuery"}' }
        ],
        toolCallBatchIndices: [0, 0, 0, 0],
        batchUsages: [{ inputTokens: 120, outputTokens: 30, totalTokens: 150 }],
        finalRoundUsage: { inputTokens: 200, outputTokens: 40, totalTokens: 240 }
    });

    const resultRows = rows.filter(r => r.visualRole === 'tool-result');
    assert.equal(resultRows.length, 3);
    assert.deepEqual(resultRows.map(r => r.key), ['tool-result:0', 'tool-result:1', 'tool-result:2']);

    assert.equal(resultRows[0].message.parts[0].toolName, 'FileOperator');
    assert.equal(resultRows[0].message.parts[0].tcrId, 'tcr-100');
    assert.equal(resultRows[0].message.parts[0].toolCallId, 'call_fo');
    assert.equal(resultRows[0].message.parts[0].pairedToolCallKey, 'tool-call:1');
    assert.equal(resultRows[0].roundUsage, undefined);

    assert.equal(resultRows[1].message.parts[0].toolName, 'LinuxShellExecutor');
    assert.equal(resultRows[1].message.parts[0].toolCallId, 'call_sh');
    assert.equal(toolHasError(resultRows[1].message), true);
    assert.equal(resultRows[1].roundUsage, undefined);

    assert.equal(resultRows[2].message.parts[0].toolName, 'ToolCallRecordQuery');
    assert.equal(resultRows[2].message.parts[0].tcrId, undefined);
    assert.equal(resultRows[2].message.parts[0].toolCallId, 'call_q');
    // 同一批的 roundUsage 只挂在最后一条拆分后的结果行，避免重复计数
    assert.equal(resultRows[2].roundUsage?.inputTokens, 120);
    assert.equal(resultRows[2].roundNumber, 1);

    assert.deepEqual(toolMetadata(resultRows[0].message), {
        names: 'FileOperator',
        ids: 'fo',
        recordIds: 'tcr-100'
    });

    // tcrId 与配对后的 toolCallId 都能被搜索命中
    const item = {
        key: 'rec-split',
        record: { id: 'rec-split', response: { text: '' } },
        inputMessages: [],
        outputRows: rows
    };
    const byTcr = buildSearchIndex([item], 'tcr-101');
    assert.equal(byTcr.matches.length, 1);
    assert.equal(byTcr.matches[0].expansionKey, 'rec-split:output:tool-result:1');
    assert.equal(byTcr.matches[0].field, 'content');

    const byCallId = buildSearchIndex([item], 'fo');
    assert.deepEqual(byCallId.matches.map(m => m.expansionKey), ['rec-split:output:tool-call:1', 'rec-split:output:tool-result:0']);
});

test('toolResultFromBlock treats emoji-prefixed ✅ SUCCESS as success instead of error', () => {
    const expanded = expandMessage({
        role: 'user',
        parts: [{
            kind: 'text',
            text: [
                '[[VCP调用结果信息汇总:',
                '- 工具名称: TopicMemo',
                '- 执行状态: ✅ SUCCESS',
                '- 返回内容: 正常',
                'VCP调用结果结束]]'
            ].join('\n')
        }]
    });
    assert.equal(expanded.length, 1);
    assert.equal(toolHasError(expanded[0]), false);
});

test('buildTimeline filters direct hosted batch receipts without tool placeholders while preserving real user messages', () => {
    const receipt = (id) => ({
        role: 'user',
        parts: [{ kind: 'text', text: `<<<[VCP_TOOL_BATCH_START:${id}]>>>\n\n[本轮工具调用摘要:]\nFileOperator 调用成功\n[本轮工具调用摘要结束]\n\n<<<[VCP_TOOL_BATCH_END:${id}]>>>` }],
    });
    const textMsg = (role, text) => ({ role, parts: [{ kind: 'text', text }] });

    const r1 = {
        id: 't1',
        request: { messages: [textMsg('system', 'sys'), textMsg('user', '第一问')] },
        response: { text: '好的' },
    };
    // 上一轮首轮纯工具无正文、连续两批回执 + 最终答复，随后是第二问 + 带文字引用的用户消息
    const r2 = {
        id: 't2',
        request: {
            messages: [
                ...r1.request.messages,
                receipt('1001'),
                receipt('1002'),
                textMsg('assistant', '查完了'),
                textMsg('user', '第二问'),
                textMsg('user', `请看这段回执：\n${receipt('9999').parts[0].text}`),
            ],
        },
        response: { text: '继续' },
    };
    // 历史截断变短（messages.length < previousCount）回退全量展示：历史里散布的托管回执全滤，真实 user 保留
    const r3 = {
        id: 't3',
        request: {
            messages: [
                textMsg('system', 'sys'),
                textMsg('assistant', '旧轮'),
                receipt('2001'),
                textMsg('user', '截断后提问'),
            ],
        },
        response: { text: '收尾' },
    };

    const items = buildTimeline([r1, r2, r3]);
    // r2 增量前导的两条托管回执被滤掉，保留「第二问」与带提问文字引用的消息
    assert.equal(items[1].inputMessages[0].parts[0].text, '第二问');
    assert.match(items[1].inputMessages[1].parts[0].text, /^请看这段回执：/);
    assert.equal(items[1].inputMessages.length, 2);
    // r3 历史截断回退全量：旧 assistant 与旧托管回执均被滤掉，仅留 system 与「截断后提问」
    assert.deepEqual(items[2].inputMessages.map(m => m.parts[0].text), ['sys', '截断后提问']);

    // 跨多轮增量切片中首轮纯工具调用（user 后紧跟无 assistant 正文的托管回执）应被过滤；
    // 带图片附件 + 文本恰好是闭合 batch 标记的用户消息不得被误吞
    const r4 = {
        id: 't4',
        request: {
            messages: [
                ...r3.request.messages,
                textMsg('user', '上一轮旧问'),
                receipt('3001'),
                receipt('3002'),
                textMsg('assistant', '查好了'),
                {
                    role: 'user',
                    parts: [
                        { kind: 'text', text: receipt('4001').parts[0].text },
                        { kind: 'image', media: { id: 'img-1' } },
                    ],
                },
            ],
        },
        response: { text: '好的' },
    };
    const itemsWithEdge = buildTimeline([r1, r2, r3, r4]);
    assert.equal(itemsWithEdge[3].inputMessages.length, 2);
    assert.equal(itemsWithEdge[3].inputMessages[0].parts[0].text, '上一轮旧问');
    assert.equal(itemsWithEdge[3].inputMessages[1].parts.some(p => p.kind === 'image'), true);

    // 以未闭合批次头开头的真实用户提问不得被误吞；超长被 truncateText 截断的真实托管回执仍应被过滤
    const r5 = {
        id: 't5',
        request: {
            messages: [
                ...r4.request.messages,
                textMsg('user', '<<<[VCP_TOOL_BATCH_START:5001]>>>\n\n[本轮工具调用摘要:]\n很长很长...\n…[已截断 12000 个字符]'),
                textMsg('user', '<<<[VCP_TOOL_BATCH_START:demo]>>> 这段标记为什么没闭合？后面是真实提问'),
            ],
        },
        response: { text: '已说明' },
    };
    const itemsWithUnclosed = buildTimeline([r1, r2, r3, r4, r5]);
    assert.deepEqual(
        itemsWithUnclosed[4].inputMessages.map(m => m.parts[0].text),
        ['<<<[VCP_TOOL_BATCH_START:demo]>>> 这段标记为什么没闭合？后面是真实提问'],
    );
});

test('buildOutputRows：行首单行三反引号与波浪围栏下与记录器围栏规则完全同构', () => {
    const text = [
        '```inline```',
        '~~~',
        '<<<[VCP_TOOL_BATCH_START:fake]>>>',
        '~~~',
        '先查一下',
        '<<<[VCP_TOOL_BATCH_START:b1]>>>',
        '```js',
        'const x = 1;',
        '<<<[VCP_TOOL_BATCH_END:b1]>>>',
        '再查一下',
        '<<<[VCP_TOOL_BATCH_START:b2]>>>',
        'ok',
        '<<<[VCP_TOOL_BATCH_END:b2]>>>',
        '完成',
    ].join('\n');
    const rows = buildOutputRows({
        text,
        batchUsages: [
            { inputTokens: 1000, outputTokens: 20, totalTokens: 1020 },
            { inputTokens: 1000, outputTokens: 30, totalTokens: 1030 },
        ],
        trailingRoundUsage: { inputTokens: 1000, outputTokens: 40, totalTokens: 1040 },
    });
    assert.deepEqual(
        rows.filter(r => r.roundNumber != null).map(r => [r.visualRole, r.roundNumber, r.roundUsage?.outputTokens]),
        [
            ['tool-result', 1, 20],
            ['tool-result', 2, 30],
            ['assistant', 3, 40],
        ],
    );
});
