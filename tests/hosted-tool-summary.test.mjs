import test from 'node:test';
import assert from 'node:assert/strict';

import {
    extractHostedCallInfo,
    isVcpResultStatusSuccess,
    pairBatchToolResults,
    parseHostedToolBatch,
    parseHostedToolSummaryEntry,
    parseHostedToolSummaryText
} from '../modules/renderer/hostedToolSummary.js';

test('parseHostedToolSummaryEntry handles standard, missing-tcrId, comma-ID, and status-like tool names', () => {
    const ok = parseHostedToolSummaryEntry('FileOperator 调用成功 (记录ID: tcr-1797-abc)');
    assert.deepEqual(ok, {
        toolName: 'FileOperator',
        status: 'success',
        statusText: '调用成功',
        isError: false,
        tcrId: 'tcr-1797-abc',
        rawEntry: 'FileOperator 调用成功 (记录ID: tcr-1797-abc)'
    });

    const noId = parseHostedToolSummaryEntry('ToolCallRecordQuery 调用成功');
    assert.deepEqual(noId, {
        toolName: 'ToolCallRecordQuery',
        status: 'success',
        statusText: '调用成功',
        isError: false,
        rawEntry: 'ToolCallRecordQuery 调用成功'
    });

    const commaId = parseHostedToolSummaryEntry('Demo 调用成功，记录 ID: record-123');
    assert.equal(commaId.toolName, 'Demo');
    assert.equal(commaId.tcrId, 'record-123');
    assert.equal(commaId.isError, false);

    // 工具名自身包含 Error/Success/Timeout 时不得误判状态
    const errorToolOk = parseHostedToolSummaryEntry('ErrorReporter 调用成功 (记录ID: tcr-err-01)');
    assert.equal(errorToolOk.toolName, 'ErrorReporter');
    assert.equal(errorToolOk.status, 'success');
    assert.equal(errorToolOk.isError, false);

    const rejected = parseHostedToolSummaryEntry('LinuxShellExecutor 调用拒绝 (记录ID: tcr-rej-01) (审批意见: 危险命令)');
    assert.equal(rejected.toolName, 'LinuxShellExecutor');
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.isError, true);
    assert.equal(rejected.tcrId, 'tcr-rej-01');

    const timeout = parseHostedToolSummaryEntry('VSearch 调用超时 (记录ID: tcr-to-01)');
    assert.equal(timeout.status, 'timeout');
    assert.equal(timeout.isError, true);

    assert.equal(parseHostedToolSummaryEntry('控制摘要'), null);
    assert.equal(parseHostedToolSummaryEntry('ok'), null);
});

test('parseHostedToolSummaryText rejects non-structured stubs and splits multi-entry summaries', () => {
    assert.equal(parseHostedToolSummaryText('控制摘要').hasStructuredSummary, false);
    assert.equal(parseHostedToolSummaryText('ok').hasStructuredSummary, false);

    const multi = parseHostedToolSummaryText(
        'FileOperator 调用成功 (记录ID: tcr-1)；LinuxShellExecutor 调用失败 (记录ID: tcr-2)；ToolCallRecordQuery 调用成功。'
    );
    assert.equal(multi.hasStructuredSummary, true);
    assert.equal(multi.entries.length, 3);
    assert.deepEqual(
        multi.entries.map(e => [e.toolName, e.status, e.isError, e.tcrId ?? null]),
        [
            ['FileOperator', 'success', false, 'tcr-1'],
            ['LinuxShellExecutor', 'failure', true, 'tcr-2'],
            ['ToolCallRecordQuery', 'success', false, null]
        ]
    );
});

test('parseHostedToolBatch merges matched inline blocks and preserves unmatched archery mark_history blocks', () => {
    const batchBody = [
        '[[VCP调用结果信息汇总:',
        '- 工具名称: TopicMemo',
        '- 执行状态: ✅ SUCCESS',
        '- 返回内容: 纪要内容',
        'VCP调用结果结束]]',
        '[[VCP调用结果信息汇总:',
        '- 工具名称: SilentArcheryTool',
        '- 执行状态: ✅ SUCCESS',
        '- 返回内容: 静默但标记保留历史',
        'VCP调用结果结束]]',
        '',
        '[本轮工具调用摘要:]',
        'TopicMemo 调用成功 (记录ID: tcr-tm-1)；FileOperator 调用失败 (记录ID: tcr-fo-2)。',
        '[本轮工具调用摘要结束]'
    ].join('\n');

    const parsed = parseHostedToolBatch(batchBody);
    assert.equal(parsed.hasStructuredSummary, true);
    assert.equal(parsed.items.length, 3);
    assert.equal(parsed.items[0].toolName, 'TopicMemo');
    assert.equal(parsed.items[0].tcrId, 'tcr-tm-1');
    assert.match(parsed.items[0].displayText, /纪要内容/);
    assert.equal(parsed.items[1].toolName, 'FileOperator');
    assert.equal(parsed.items[1].isError, true);
    assert.equal(parsed.items[2].kind, 'inline-block');
    assert.equal(parsed.items[2].toolName, 'SilentArcheryTool');
    assert.equal(parsed.items[2].isError, false);
});

test('isVcpResultStatusSuccess handles emoji prefixes cleanly', () => {
    assert.equal(isVcpResultStatusSuccess('✅ SUCCESS'), true);
    assert.equal(isVcpResultStatusSuccess('调用成功'), true);
    assert.equal(isVcpResultStatusSuccess('❌ ERROR'), false);
    assert.equal(isVcpResultStatusSuccess('TIMEOUT'), false);
});

test('extractHostedCallInfo handles truncated vcptools JSON and JEV semantic calls', () => {
    const truncated = extractHostedCallInfo({
        toolName: 'vcptools',
        input: '{"tool_name":"FileOperator","archery":"no_reply","content":"super long...'
    });
    assert.deepEqual(truncated, { realToolName: 'FileOperator', isArchery: true, isJev: false });

    const jev = extractHostedCallInfo({
        toolName: 'vcptools',
        input: '{"JEV":"请使用 {联网搜索} 搜索【VCP】","maid":"Nova"}'
    });
    assert.deepEqual(jev, { realToolName: 'JEV', isArchery: false, isJev: true });
});

test('pairBatchToolResults handles silent archery, failed archery pushed to head, duplicates, and JEV fallback', () => {
    const calls = [
        { key: 'tool-call:0', toolCallId: 'call_arch_ok', toolName: 'vcptools', input: '{"tool_name":"FileOperator","archery":"no_reply"}' },
        { key: 'tool-call:1', toolCallId: 'call_norm_fo', toolName: 'vcptools', input: '{"tool_name":"FileOperator"}' },
        { key: 'tool-call:2', toolCallId: 'call_arch_fail', toolName: 'vcptools', input: '{"tool_name":"LinuxShellExecutor","archery":"no_reply"}' },
        { key: 'tool-call:3', toolCallId: 'call_jev', toolName: 'vcptools', input: '{"JEV":"请使用 {联网搜索} 查资料"}' }
    ];
    const parsed = parseHostedToolBatch([
        '[本轮工具调用摘要:]',
        // streamHandler 把失败的 archery 排在 normalCalls 前面，且 call_arch_ok 静默成功不进摘要
        'LinuxShellExecutor 调用失败 (记录ID: tcr-fail)；FileOperator 调用成功 (记录ID: tcr-fo)；VSearch 调用成功 (记录ID: tcr-vs)。',
        '[本轮工具调用摘要结束]'
    ].join('\n'));

    const pairs = pairBatchToolResults(calls, parsed.items);
    assert.deepEqual(pairs, [
        { toolCallId: 'call_arch_fail', pairedToolCallKey: 'tool-call:2', matchMode: 'exact-name' },
        { toolCallId: 'call_norm_fo', pairedToolCallKey: 'tool-call:1', matchMode: 'exact-name' },
        { toolCallId: 'call_jev', pairedToolCallKey: 'tool-call:3', matchMode: 'jev-fallback' }
    ]);
});

test('pairBatchToolResults does not misattribute failed normal call to silent-success archery of the same name', () => {
    const calls = [
        { key: 'tool-call:0', toolCallId: 'call_norm_fail', toolName: 'vcptools', input: '{"tool_name":"FileOperator"}' },
        { key: 'tool-call:1', toolCallId: 'call_arch_ok', toolName: 'vcptools', input: '{"tool_name":"FileOperator","archery":"no_reply"}' }
    ];
    const parsed = parseHostedToolBatch([
        '[本轮工具调用摘要:]',
        'FileOperator 调用失败 (记录ID: tcr-norm-fail)。ToolCallRecordQuery 调用成功。',
        '[本轮工具调用摘要结束]'
    ].join('\n'));
    assert.equal(parsed.items.length, 2);

    const pairs = pairBatchToolResults(calls, parsed.items);
    assert.equal(pairs[0]?.toolCallId, 'call_norm_fail');
    assert.equal(pairs[0]?.pairedToolCallKey, 'tool-call:0');
    assert.equal(pairs[1], null);
});
