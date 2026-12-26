const test = require('node:test');
const assert = require('node:assert/strict');

const call = id => ({
    id, type: 'function',
    function: { name: 'vcptools', arguments: '{"tool_name":"Demo"}' },
});
const receipt = id => `<<<[VCP_TOOL_BATCH_START:${id}]>>>\n回执 ${id}\n<<<[VCP_TOOL_BATCH_END:${id}]>>>`;
const batch = id => `\n<<<[ROLE_DIVIDE_USER]>>>\n${receipt(id)}\n<<<[END_ROLE_DIVIDE_USER]>>>\n`;

test('request assembly replays real receipts without historical native calls and synthetic results', async () => {
    const { assembleRequestMessages } = await import('../modules/chat/chatContextPipeline.js');
    const first = [call('a'), call('b')], second = [call('c')];
    // 聊天核心落盘的两轮托管调用回复：正文、原生调用、真实回执按出现顺序分段
    const saved = {
        id: 'reply', role: 'assistant', content: `A${batch('one')}B${batch('two')}C`,
        assistantSegments: [
            { content: 'A' }, { tool_calls: first }, { content: batch('one'), receipt: true }, { content: 'B' },
            { tool_calls: second }, { content: batch('two'), receipt: true }, { content: 'C' },
        ],
    };
    const user = { id: 'next', role: 'user', content: 'next' };
    const { messagesForVCP, retainedHistory } = await assembleRequestMessages({
        electronAPI: {}, context: { agentId: 'a' }, tavernRules: [],
        history: [{ id: 'prior', role: 'user', content: 'prior' }, saved, user],
        agentConfig: { contextMessageWindowSize: 2 },
        systemPromptPrefix: '', systemPromptAppend: '',
        buildMessageContent: ({ message }) => message.content,
    });
    assert.equal(retainedHistory.length, 2);
    assert.deepEqual(messagesForVCP.map(message => message.role),
        ['assistant', 'user', 'assistant', 'user', 'assistant', 'user']);
    assert.deepEqual(messagesForVCP.map(message => message.content[0].text),
        ['A', receipt('one'), 'B', receipt('two'), 'C', 'next']);
    assert.ok(messagesForVCP.every(message => !message.tool_calls && !message.tool_call_id));
});


test('editing model prose keeps display records and real receipt replay in sync', async () => {
    const { reconcileEditedAssistantSegments, expandHostedHistoryMessage } = await import('../modules/chat/hostedToolHistory.js');
    const original = 'before' + batch('one') + 'after';
    const segments = [{ content: 'before' }, { tool_calls: [call('a')] },
        { content: batch('one'), receipt: true }, { content: 'after' }];
    assert.equal(reconcileEditedAssistantSegments(segments, original), segments);
    for (const text of [original.replace('before', 'new before'), original + '!', '']) {
        const edited = reconcileEditedAssistantSegments(segments, text);
        assert.equal(edited.map(segment => segment.content ?? '').join(''), text);
        assert.equal(edited[1], segments[1]);
        const replay = expandHostedHistoryMessage(JSON.parse(JSON.stringify({ role: 'assistant', content: text, assistantSegments: edited })));
        assert.deepEqual(replay.filter(message => message.role === 'user').map(message => message.content), text ? [receipt('one')] : []);
        assert.ok(replay.every(message => !message.tool_calls && !message.tool_call_id));
    }
});

test('failed or interrupted hosted calls cannot poison subsequent requests', async () => {
    const { expandHostedHistoryMessage } = await import('../modules/chat/hostedToolHistory.js');
    const broken = batch('broken').slice(0, -12);
    const assistantSegments = [
        { tool_calls: [call('ok')] }, { content: batch('ok') },
        { tool_calls: [call('broken')] }, { content: broken },
        { tool_calls: [call('aborted')] },
    ];
    const stored = { role: 'assistant', content: batch('ok') + broken, assistantSegments };
    assert.deepEqual(expandHostedHistoryMessage(stored), [{ role: 'user', content: receipt('ok') }]);
    assert.equal(stored.assistantSegments, assistantSegments);
    const { projectGroupFloor } = require('../Groupmodules/groupHostedHistory.js');
    assert.deepEqual(projectGroupFloor(stored, [], 'Nova', stored.content, msg => msg),
        [{ role: 'user', content: receipt('ok') }]);
});

test('compaction retains receipt and extracts sealed diary locally without replaying its call', async () => {
    const { prepareCompactionState } = await import('../modules/chat/contextCompactionState.js');
    const diaryCall = id => ({ ...call(id), function: { name: 'vcptools', arguments: JSON.stringify({
        tool_name: 'DailyNote', command: 'create', Content: '正文', fileName: id,
    }) } });
    const content = batch('ok');
    const { messages, diaries } = prepareCompactionState([{ role: 'assistant', content, assistantSegments: [
        { tool_calls: [diaryCall('sealed'), call('ordinary')] }, { content },
        { tool_calls: [diaryCall('aborted')] },
    ] }]);
    assert.deepEqual(messages, [{ role: 'user', content: receipt('ok') }]);
    assert.equal(diaries.length, 1);
    assert.equal(diaries[0].content, '正文');
});

const preview = (...parts) => ({ choices: [], vcp_fc_preview: { parts } });