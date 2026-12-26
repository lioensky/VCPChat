const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const HEARTBEAT = '[系统提示:] 请继续';

/** 心跳的请求体由聊天核心经 prepare 组装，走的是这条共用管线。 */
async function assemble(history, temporaryPrompt = HEARTBEAT) {
    const { assembleRequestMessages } = await import('../modules/chat/chatContextPipeline.js');
    const { messagesForVCP } = await assembleRequestMessages({
        electronAPI: { tavernGetRules: async () => ({ success: true, store: { rules: [] } }) },
        agentConfig: { name: 'Nova', systemPrompt: 'You are Nova.' },
        history, context: { agentId: 'agent-1', topicId: 'topic-1' }, temporaryPrompt,
    });
    return messagesForVCP;
}

test('Flowlock preserves history timestamps for OneRing and ends with a user heartbeat', async () => {
    const history = [
        { id: 'user-1', role: 'user', content: '开始任务', timestamp: 1000 },
        { id: 'assistant-1', role: 'assistant', content: '第一阶段完成', timestamp: 2000 },
        { id: 'legacy', role: 'assistant', content: '旧消息没有合法时间戳', timestamp: '3000' }
    ];
    const sentMessages = await assemble(history);

    assert.deepEqual(JSON.parse(JSON.stringify(sentMessages[1].__vcpchatTimestampMeta)), {
        messageId: 'user-1',
        role: 'user',
        timestamp: 1000
    });
    assert.deepEqual(JSON.parse(JSON.stringify(sentMessages[2].__vcpchatTimestampMeta)), {
        messageId: 'assistant-1',
        role: 'assistant',
        timestamp: 2000
    });
    assert.equal(sentMessages[3].__vcpchatTimestampMeta, undefined);
    assert.equal(sentMessages.at(-1).role, 'user');
    assert.match(sentMessages.at(-1).content[0].text, /^\[系统提示:\] 请继续$/);
});

test('Flowlock propagates isPluginIntent and speakerName only for marked assistant history', async () => {
    const history = [
        { id: 'user-1', role: 'user', content: '普通用户', timestamp: 1000, _metadata: { isPluginIntent: true, speaker_name: 'Fake' } },
        { id: 'assistant-plain', role: 'assistant', content: '普通回复', timestamp: 2000 },
        { id: 'assistant-intent', role: 'assistant', content: '[Nova的发言]:\n派工正文', timestamp: 3000, _metadata: { isPluginIntent: true, speaker_name: 'Nova' } },
    ];
    const sentMessages = await assemble(history);

    assert.deepEqual(JSON.parse(JSON.stringify(sentMessages[1].__vcpchatTimestampMeta)), {
        messageId: 'user-1',
        role: 'user',
        timestamp: 1000
    });
    assert.deepEqual(JSON.parse(JSON.stringify(sentMessages[2].__vcpchatTimestampMeta)), {
        messageId: 'assistant-plain',
        role: 'assistant',
        timestamp: 2000
    });
    assert.deepEqual(JSON.parse(JSON.stringify(sentMessages[3].__vcpchatTimestampMeta)), {
        messageId: 'assistant-intent',
        role: 'assistant',
        timestamp: 3000,
        isPluginIntent: true,
        speakerName: 'Nova'
    });
});

// 心跳怎样提交（immediate、提示词、话题忙时改期）在主进程：tests/flowlock-service.test.cjs。

test('buildVcpChatExtensionsFromMessages forwards isPluginIntent only in single-chat and strips internal meta', () => {
    const vm = require('node:vm');
    const source = fs.readFileSync(path.join(__dirname, '..', 'modules', 'chat', 'chatRequestBody.js'), 'utf8');
    const hashStart = source.indexOf('function extractTextForHash(');
    const projectHomeIdx = source.indexOf('const PROJECT_FORGE_SERVICE', hashStart);
    const stripStart = source.indexOf('function stripInternalMessageMetadata(');
    const stripEnd = source.indexOf('function omitUnsetOptionalModelParams(');
    assert.ok(hashStart > 0 && stripStart > hashStart && stripEnd > stripStart, 'chatRequestBody helper slice markers must exist');
    const hashEnd = projectHomeIdx > hashStart && projectHomeIdx < stripStart ? projectHomeIdx : stripStart;
    const sandbox = {
        crypto: require('node:crypto'),
        Date,
        buildRequestContext: () => null,
    };
    vm.runInNewContext(`${source.slice(hashStart, hashEnd)}\n${source.slice(stripStart, stripEnd)}\nthis.exports = { buildVcpChatExtensionsFromMessages, stripInternalMessageMetadata };`, sandbox);
    const { buildVcpChatExtensionsFromMessages, stripInternalMessageMetadata } = sandbox.exports;

    const messages = [
        {
            role: 'assistant',
            content: '[Nova的发言]:\n排查图谱',
            __vcpchatTimestampMeta: {
                messageId: 'm-intent',
                role: 'assistant',
                timestamp: 1700000000000,
                isPluginIntent: true,
                speakerName: 'Nova'
            }
        },
        {
            role: 'user',
            content: 'fake',
            __vcpchatTimestampMeta: {
                messageId: 'm-user',
                role: 'user',
                timestamp: 1700000001000,
                isPluginIntent: true,
                speakerName: 'Fake'
            }
        }
    ];

    const single = buildVcpChatExtensionsFromMessages(messages, { agentId: 'kerr', topicId: 'topic_1', isGroupMessage: false }, 'req-1');
    assert.equal(single.messageTimestampBindings[0].isPluginIntent, true);
    assert.equal(single.messageTimestampBindings[0].speakerName, 'Nova');
    assert.equal('isPluginIntent' in single.messageTimestampBindings[1], false);

    const blockedByOption = buildVcpChatExtensionsFromMessages(messages, { agentId: 'kerr', topicId: 'topic_1', isGroupMessage: false }, 'req-2', { allowPluginIntent: false });
    assert.equal('isPluginIntent' in blockedByOption.messageTimestampBindings[0], false);

    const blockedByGroup = buildVcpChatExtensionsFromMessages(messages, { agentId: 'grp', topicId: 'topic_g', isGroupMessage: true }, 'req-3');
    assert.equal('isPluginIntent' in blockedByGroup.messageTimestampBindings[0], false);

    const stripped = stripInternalMessageMetadata(messages);
    assert.equal('__vcpchatTimestampMeta' in stripped[0], false);
    assert.equal('__vcpchatTimestampMeta' in stripped[1], false);
});
