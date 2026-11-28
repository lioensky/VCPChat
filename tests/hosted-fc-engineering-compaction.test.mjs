import test from 'node:test';
import assert from 'node:assert/strict';
import { collectConversationScope } from '../modules/ui-system/conversation-scope.js';
import { extractFileChanges } from '../modules/ui-system/message-file-changes.js';
import { prepareCompactionState } from '../modules/chat/contextCompactionState.js';
import { buildCompactionMessages, createCheckpointMessage } from '../modules/chat/contextCompactionPrompts.js';
import { contextExceedsCompactableBudget, estimateContextTokens } from '../modules/chat/contextCompactionService.js';
import { createMainChatStreamConsumer } from '../modules/renderer/mainChatStreamConsumer.js';

const native = (id, args, name = 'vcptools') => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const forge = (id, projectId, path) => native(id, { tool_name: 'ProjectForge', command: 'EditCode', projectId, path });
const result = (body, status = 'SUCCESS') => `[[VCP调用结果信息汇总:\n- 工具名称: ProjectForge\n- 执行状态: ${status}\n- 返回内容: ${body}\nVCP调用结果结束]]`;
const batch = (id, text) => `<<<[VCP_TOOL_BATCH_START:${id}]>>>\n${text}\n<<<[VCP_TOOL_BATCH_END:${id}]>>>`;
const wrapped = (id, text) => `\n<<<[ROLE_DIVIDE_USER]>>>\n${batch(id, text)}\n<<<[END_ROLE_DIVIDE_USER]>>>\n`;
const edit = (path, projectId) => `## ✅ 已写入 · \`${path}\`\n- 节点 \`n1\` · 批次 \`b8\` · 工程 \`${projectId}\`\n### Diff (+3 -1)`;
const bubble = assistantSegments => ({ id: 'a', role: 'assistant', content: assistantSegments.map(s => s.content ?? '').join(''), assistantSegments });
const tick = () => new Promise(resolve => setImmediate(resolve));

test('topic scope uses FC calls, actual batches and chronology, not foreign or JEV arguments', () => {
    const input = bubble([
        { tool_calls: [forge('1', 'first', 'src/a.js'), native('p', { tool_name: 'PowerShellExecutor', command: 'ExecutePowerShell', powershell: 'Write-Output  a' })] },
        { content: wrapped('1', result(edit('src/a.js', 'first'))) },
        { tool_calls: [forge('2', 'second', 'src/a.js'), native('3', { tool_name: 'ProjectForge', projectId: 'foreign' }, 'other'), native('4', { JEV: 'ProjectForge projectId: imaginary' })] },
    ]);
    const scope = collectConversationScope([input]);
    assert.deepEqual(scope.projectIds, ['second', 'first']);
    assert.deepEqual([...scope.batchIds], [8]);
    assert.ok(scope.commands.has('Write-Output  a'));
});

test('parallel Forge receipts confirm only actual changes and cannot borrow project IDs from another FC batch', () => {
    const input = bubble([
        { tool_calls: [forge('1', 'first', 'src/a.js'), forge('2', 'second', 'src/b.js')] },
        { receipt: true, content: wrapped('1', `${result(edit('src/b.js', 'second'))}\n${result('denied', 'ERROR')}`) },
        { tool_calls: [forge('3', 'unfinished', 'src/c.js')] },
        { content: wrapped('2', result(edit('src/c.js', 'unfinished'))).replace('<<<[END_ROLE_DIVIDE_USER]>>>', '') },
    ]);
    assert.deepEqual(extractFileChanges(input.content, input.assistantSegments), [
        { projectId: 'second', path: 'src/b.js', op: 'edit', added: 3, removed: 1 },
    ]);
});

test('compression receives a standard sealed FC turn and audits a path carried only by its arguments', () => {
    const call = forge('read', 'p', 'src/request-only.js');
    const note = native('note', { tool_name: 'DailyNote', command: 'create', fileName: 'memo', Content: 'host-retained diary' });
    const input = bubble([{ tool_calls: [call, note] }, { content: wrapped('1', result('receipt evidence')) },
        { content: 'continuation' }, { tool_calls: [forge('pending', 'p', 'src/suspended.js')] }]);
    const snapshot = structuredClone(input);
    const state = prepareCompactionState([input]);
    const messages = buildCompactionMessages(state, {}).slice(1, -1);
    assert.deepEqual(messages.map(m => m.role), ['assistant', 'tool', 'user', 'assistant']);
    assert.deepEqual(messages[0], { role: 'assistant', content: null, tool_calls: [call] });
    assert.equal(messages[1].tool_call_id, 'read');
    assert.match(messages[2].content, /receipt evidence/);
    assert.ok(!JSON.stringify(messages).includes('src/suspended.js'));
    assert.ok(!JSON.stringify(messages).includes('host-retained diary'));
    assert.equal(state.diaries[0].content, 'host-retained diary');
    assert.ok(createCheckpointMessage(state, '<context_checkpoint>report</context_checkpoint>').contextCompaction.fidelity.missing.path.includes('src/request-only.js'));
    assert.deepEqual(input, snapshot);
});

test('live and stored budgets both charge the same original FC arguments', () => {
    const call = forge('large', 'p', 'src/' + 'x'.repeat(1800));
    const stored = bubble([{ tool_calls: [call] }]);
    const live = { role: 'assistant', content: '', tool_calls: [call] };
    assert.equal(estimateContextTokens([live]), estimateContextTokens([stored]));
    assert.ok(contextExceedsCompactableBudget([live], '', 500));
    assert.equal(contextExceedsCompactableBudget([{ role: 'assistant', content: '' }], '', 500), false);
});

test('raw next FC delta revokes an old stop; the newer batch needs both closing markers', async () => {
    const checks = [], growth = [];
    let unblock;
    const consumer = createMainChatStreamConsumer({ messageId: 'a', context: { agentId: 'agent', topicId: 'topic' } }, {
        append() {},
        onStreamContextGrowth: value => growth.push(value),
        async onToolReturnBoundary(value) {
            checks.push(value);
            if (checks.length === 1) await new Promise(resolve => { unblock = resolve; });
        },
    });
    const send = chunk => {
        for (const part of consumer.normalizeChunks(chunk)) consumer.consume(typeof part === 'string'
            ? { type: 'chunk', text: part } : { type: 'hosted_tool_calls', tool_calls: part.vcpHostedToolCalls });
    };
    const text = content => send({ choices: [{ delta: { content } }] });
    const calls = (...tool_calls) => send({ choices: [{ delta: { tool_calls } }] });
    try {
        const first = forge('first', 'p', 'first.js');
        const next = forge('second', 'p', 'second.js');
        calls(first);
        await tick();
        assert.deepEqual(growth[0].tool_calls, [first]);
        assert.equal(checks.length, 0);
        text(wrapped('1', 'done'));
        await tick();
        assert.deepEqual(checks[0].tool_calls, [first]);
        assert.deepEqual(growth[0].tool_calls, [first]);
        const midpoint = 14;
        calls({ ...next, function: { ...next.function, arguments: next.function.arguments.slice(0, midpoint) } });
        assert.equal(checks[0].isActive(), false);
        calls({ function: { arguments: next.function.arguments.slice(midpoint) } });
        const receipt = wrapped('2', 'done');
        const close = receipt.indexOf('<<<[END_ROLE_DIVIDE_USER]>>>');
        text(receipt.slice(0, close));
        unblock();
        await tick();
        assert.equal(checks.length, 1);
        text(receipt.slice(close));
        await tick();
        assert.deepEqual(checks[1].tool_calls, [first, next]);
        assert.equal(checks[1].isActive(), true);
    } finally {
        consumer.dispose();
    }
});
