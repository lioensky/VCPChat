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

function loadFlowlockIntegration({
    history = [], submitResult = { success: true, id: 'entry-1' }, continueWritingPrompt = '请继续',
    apiOverrides = {}, managerOverrides = {},
} = {}) {
    let continueWritingForContext;
    const submitted = [];
    const chatAPI = {
        getChatHistory: async () => history,
        getAgentConfig: async () => ({ name: 'Nova', model: 'test-model' }),
        chatCoreCommand: async (name, body) => {
            submitted.push([name, JSON.parse(JSON.stringify(body))]);
            return submitResult;
        },
        ...apiOverrides,
    };
    const window = {
        chatAPI,
        flowlockManager: {
            initialize: ({ continueWritingForContext: continuation }) => {
                continueWritingForContext = continuation;
            },
            recoverPendingRequests: async () => {},
            cleanup: () => {}
        },
        addEventListener: () => {}
    };
    const document = { getElementById: () => null, addEventListener: () => {} };
    const context = vm.createContext({ console: { log() {}, warn() {}, error() {} }, document, window });
    vm.runInContext(fs.readFileSync(
        path.join(__dirname, '..', 'Flowlockmodules', 'flowlock-integration.js'), 'utf8'), context);
    window.initializeFlowlockIntegration({
        chatManager: { loadChatHistory: async () => {}, isReady: () => true, ...managerOverrides },
        settings: { get: () => ({ vcpServerUrl: 'http://127.0.0.1:6005/v1/chat/completions', continueWritingPrompt }) }
    });

    const run = (extra = {}) => continueWritingForContext({ agentId: 'agent-1', topicId: 'topic-1', ...extra });
    return { run, submitted };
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

test('Flowlock submits one immediate reply request with the heartbeat prompt', async () => {
    const order = [];
    const { run, submitted } = loadFlowlockIntegration({ history: [{ role: 'assistant', content: '任务完成' }] });
    await run({ onSubmit: () => order.push(submitted.length) });
    assert.deepEqual(order, [0], 'onSubmit runs before the command is sent');
    assert.deepEqual(submitted, [['submit', {
        topic: { ownerType: 'agent', ownerId: 'agent-1', topicId: 'topic-1' },
        trigger: 'reply', prompt: HEARTBEAT, immediate: true,
    }]]);
});

test('Flowlock default includes one system prefix and the stop instruction', async () => {
    const { run, submitted } = loadFlowlockIntegration({
        history: [{ role: 'assistant', content: '任务完成' }], continueWritingPrompt: '',
    });
    await run();
    assert.equal(submitted[0][1].prompt,
        '[系统提示:] 请继续。若当前已无值得继续推进的任务或话题，请输出 [[Flowlock::Stop]] 关闭心流锁心跳。');
});

test('Flowlock reports a busy topic as TOPIC_BUSY so the round is rescheduled', async () => {
    const { run } = loadFlowlockIntegration({ submitResult: { success: false, code: 'CONFLICT', error: '话题正在回复' } });
    await assert.rejects(run(), error => error.code === 'TOPIC_BUSY');
    const offline = loadFlowlockIntegration({ submitResult: { success: false, code: 'CORE_UNAVAILABLE' } });
    await assert.rejects(offline.run(), error => error.code === 'CORE_UNAVAILABLE');
});

test('Flowlock does not submit after the session is gone or while compacting', async () => {
    const stopped = loadFlowlockIntegration();
    await assert.rejects(stopped.run({ isCurrent: () => false }), /已停止/);
    const compacting = loadFlowlockIntegration({ managerOverrides: { isContextCompacting: () => true } });
    await assert.rejects(compacting.run(), /压缩/);
    assert.equal(stopped.submitted.length + compacting.submitted.length, 0);
});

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
