const test = require('node:test');
const assert = require('node:assert/strict');

const call = id => ({
    id, type: 'function',
    function: { name: 'vcptools', arguments: '{"tool_name":"Demo"}' },
});
const receipt = id => `<<<[VCP_TOOL_BATCH_START:${id}]>>>\n回执 ${id}\n<<<[VCP_TOOL_BATCH_END:${id}]>>>`;
const batch = id => `\n<<<[ROLE_DIVIDE_USER]>>>\n${receipt(id)}\n<<<[END_ROLE_DIVIDE_USER]>>>\n`;
const frame = (tool_calls, content) => ({ choices: [{ index: 0, delta: { content, tool_calls } }] });
const complete = calls => frame(calls.map((entry, index) => ({ ...entry, index })));

async function runStream(chunks, { cancel = false } = {}) {
    const [
        { createVcpStreamBridge },
        { createMainChatStreamConsumer },
        { createStreamTransientHistory },
        { createChatHistoryPersistence },
    ] = await Promise.all([
        import('../modules/chat/vcpStreamBridge.js'),
        import('../modules/renderer/mainChatStreamConsumer.js'),
        import('../modules/chat/streamTransientHistory.js'),
        import('../modules/chat/chatHistoryPersistence.js'),
    ]);
    const messageId = 'reply';
    const context = { agentId: 'agent', topicId: 'topic' };
    const appendOrder = [];
    let visible = [], saved;
    let notify;
    const settled = new Promise(resolve => { notify = resolve; });
    const repository = {
        getHistory: async () => [],
        saveHistory: async () => assert.fail('must use the assistant transaction'),
        persistAssistant: async (_scope, terminal) => {
            saved = JSON.parse(JSON.stringify(terminal));
            return { success: true };
        },
    };
    const transient = createStreamTransientHistory({
        repository, currentHistory: { get: () => visible, replace: history => { visible = history; } },
    });
    const persistence = createChatHistoryPersistence(repository);
    const bridge = createVcpStreamBridge({
        createConsumer: event => createMainChatStreamConsumer(event, {
            start: message => transient.prepare(message, context, { visible: true }),
            append: (_id, value) => appendOrder.push(value),
            async projectTerminal(id, finishReason, streamContext, { fullResponse, assistantSegments }) {
                const projected = await transient.finalize({
                    messageId: id, context: streamContext, content: fullResponse, assistantSegments, finishReason, visible: true,
                });
                return { ...projected, context: streamContext, content: fullResponse, messageId: id, finishReason };
            },
            persistTerminal: projected => persistence.commit(projected),
            onSettled: notify,
        }),
    });
    const event = (type, extra) => bridge.accept({ messageId, context, type, ...extra });
    const contentChunk = content => ({ choices: [{ delta: { content } }] });
    event('start');
    for (const chunk of chunks) event('data', { chunk: typeof chunk === 'string' ? contentChunk(chunk) : chunk });
    if (cancel) await bridge.cancelOperation(messageId);
    else event('end');
    const outcome = await settled;
    await bridge.dispose();
    assert.equal(outcome.event.outcome.persistence.status, 'saved');
    return { saved, appendOrder };
}

test('two hosted rounds keep batch positions and original parallel IDs through durable history', { timeout: 3000 }, async () => {
    const first = [call('a'), call('b')], second = [call('c')];
    const { saved, appendOrder } = await runStream([
        frame(first.map((entry, index) => ({
            ...entry, index, function: { ...entry.function, arguments: '{"tool_' },
        })), 'A'),
        frame([1, 0].map(index => ({ index, function: { arguments: 'name":"Demo"}' } }))),
        batch('one').slice(0, -8), batch('one').slice(-8) + 'B',
        complete(second), batch('two') + 'C',
    ]);
    assert.deepEqual(appendOrder, ['A', { vcpHostedToolCalls: first },
        batch('one').slice(0, -8), batch('one').slice(-8) + 'B',
        { vcpHostedToolCalls: second }, batch('two') + 'C']);
    assert.deepEqual(saved.assistantSegments, [
        { content: 'A' }, { tool_calls: first }, { content: batch('one').trimEnd(), receipt: true }, { content: '\nB' },
        { tool_calls: second }, { content: batch('two').trimEnd(), receipt: true }, { content: '\nC' },
    ]);
    assert.equal(saved.content, `A${batch('one')}B${batch('two')}C`);
});

test('FC-only cancellation persists the partial call without injecting placeholder text', { timeout: 3000 }, async () => {
    const tools = [call('a')];
    const { saved } = await runStream([complete(tools)], { cancel: true });
    assert.equal(saved.content, '');
    assert.deepEqual(saved.assistantSegments, [{ tool_calls: tools }]);
    assert.equal(saved.finishReason, 'cancelled');
});

test('request assembly replays real receipts without historical native calls and synthetic results', async () => {
    const { assembleRequestMessages } = await import('../modules/chat/chatContextPipeline.js');
    const first = [call('a'), call('b')], second = [call('c')];
    const { saved } = await runStream([
        'A', complete(first), batch('one'), 'B',
        complete(second), receipt('two') + 'C',
    ]);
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
test('preview cancellation preserves raw prefixes, not native calls', async () => {
    const raw = '{"content":"<script>\\u00';
    const { saved } = await runStream([preview({ index: 1, arguments: '{}' }, { index: 0, name: 'abc', arguments: raw })], { cancel: true });
    const [seg] = saved.assistantSegments;
    assert.equal(seg.tool_call_draft[0].arguments, raw);
    assert.equal(seg.tool_call_draft[1].arguments, '{}');
    assert.equal(seg.tool_calls, undefined);
    const { splitHostedAssistantTurns } = await import('../modules/chat/hostedToolHistory.js');
    assert.deepEqual(splitHostedAssistantTurns([seg]), []);
});
test('commit immediately replaces preview without duplicate arguments', async () => {
    const packet = complete([call('demo')]);
    packet.choices[0].delta.vcp_tool_calls_complete = true;
    const { saved, appendOrder } = await runStream([preview({ index: 0, arguments: '{' }), packet], { cancel: true });
    assert.deepEqual(saved.assistantSegments, [{ tool_calls: [call('demo')] }]);
    assert.equal(appendOrder.length, 2);
    const { createNativeToolCallStream } = await import('../modules/chat/nativeToolCallStream.js');
    const stream = createNativeToolCallStream();
    assert.equal(stream.push(packet).length, 1);
    assert.deepEqual(stream.flush(), []);
});
test('draft decoder accepts every split and resets on rejection', async () => {
    const { createDraftDecoder } = await import('../modules/renderer/fcDraft.js');
    const raw = String.raw`"a\n\u4e2d\\\""`;
    for (let i = 0; i <= raw.length; i++) {
        const decode = createDraftDecoder();
        assert.equal(decode(raw.slice(0,i)) + decode(raw.slice(i)), '"' + JSON.parse(raw) + '"');
    }
    const { saved } = await runStream([preview({ index: 0, arguments: '{' }), { vcp_fc_preview: null }, 'ok']);
    assert.equal(saved.assistantSegments, undefined);
});