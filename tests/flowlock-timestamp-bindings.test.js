const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function loadFlowlockIntegration({
    history, onSend, continueWritingPrompt = '请继续',
    baseURI = require('node:url').pathToFileURL(path.resolve(__dirname, '../main.html')).href,
    onImport = () => {}, apiOverrides = {}, mutationOverrides = {}, managerOverrides = {},
    onFinalized = async () => {}
}) {
    let continueWritingForContext;
    const chatAPI = {
        getChatHistory: async () => history,
        getAgentConfig: async () => ({
            name: 'Nova',
            model: 'test-model',
            streamOutput: true,
            systemPrompt: 'You are Nova.'
        }),
        tavernGetRules: async () => ({ success: true, store: { rules: [] } }),
        sendToVCP: async (...args) => {
            onSend(...args);
            return {};
        }
    };
    Object.assign(chatAPI, apiOverrides);
    const window = {
        chatAPI,
        electronAPI: chatAPI,
        VCPMainChatState: {
            snapshot: () => ({ selectedItem: { id: 'agent-1' }, topicId: 'topic-1' })
        },
        flowlockManager: {
            initialize: ({ continueWritingForContext: continuation }) => {
                continueWritingForContext = continuation;
            },
            recoverPendingRequests: async () => {},
            handleFinalizedMessage: onFinalized,
            cleanup: () => {}
        },
        addEventListener: () => {}
    };
    const document = {
        baseURI,
        getElementById: () => null,
        addEventListener: () => {}
    };
    const context = vm.createContext({
        console,
        document,
        window,
        setTimeout,
        clearTimeout,
        Promise,
        URL
    });
    const source = fs.readFileSync(
        path.join(__dirname, '..', 'Flowlockmodules', 'flowlock-integration.js'),
        'utf8'
    );
    // Keep the production URL expression intact; only route loading to the host realm.
    context.loadPipeline = specifier => {
        assert.equal(specifier, new URL('modules/chat/chatContextPipeline.js', baseURI).href);
        onImport(specifier);
        return import(require('node:url').pathToFileURL(path.resolve(__dirname, '../modules/chat/chatContextPipeline.js')).href);
    };
    assert.equal((source.match(/\bimport\(/g) || []).length, 1);
    vm.runInContext(source.replace(/\bimport\(/g, 'loadPipeline('), context, {
        filename: new URL('Flowlockmodules/flowlock-integration.js', baseURI).href
    });
    window.initializeFlowlockIntegration({
        chatManager: { loadChatHistory: async () => {}, isReady: () => true, ...managerOverrides },
        historyMutationAuthority: { replace: async () => {}, ...mutationOverrides },
        settings: {
            get: () => ({
                vcpServerUrl: 'http://127.0.0.1:6005/v1/chat/completions',
                vcpApiKey: 'test-key',
                continueWritingPrompt
            })
        }
    });

    return async () => continueWritingForContext({
        agentId: 'agent-1',
        topicId: 'topic-1',
        messageId: 'flowlock-request-1'
    });
}

test('Flowlock preserves history timestamps for OneRing and ends with a user heartbeat', async () => {
    const history = [
        { id: 'user-1', role: 'user', content: '开始任务', timestamp: 1000 },
        { id: 'assistant-1', role: 'assistant', content: '第一阶段完成', timestamp: 2000 },
        { id: 'legacy', role: 'assistant', content: '旧消息没有合法时间戳', timestamp: '3000' }
    ];
    let sentMessages;
    const run = loadFlowlockIntegration({
        history,
        onSend: (_url, _key, messages) => {
            sentMessages = messages;
        }
    });

    await run();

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
    let sentMessages;
    const run = loadFlowlockIntegration({
        history,
        onSend: (_url, _key, messages) => {
            sentMessages = messages;
        }
    });

    await run();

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

test('Flowlock default includes one system prefix and the stop instruction', async () => {
    let sentMessages;
    const run = loadFlowlockIntegration({
        history: [{ role: 'assistant', content: '任务完成' }],
        continueWritingPrompt: '',
        onSend: (_url, _key, messages) => { sentMessages = messages; }
    });
    await run();
    const content = sentMessages.at(-1).content[0].text;
    assert.equal(content, '[系统提示:] 请继续。若当前已无值得继续推进的任务或话题，请输出 [[Flowlock::Stop]] 关闭心流锁心跳。');
    assert.equal(content.split('[系统提示:]').length - 1, 1);
});

test('Flowlock anchors pipeline imports to the document across installation paths', async () => {
    for (const baseURI of [
        'file:///Users/test/VCPChat/main.html',
        'file:///Users/test/My%20Apps/VCPChat/main.html',
        'file:///H:/VCP/VCPMain/VCPChat/main.html'
    ]) {
        const imports = [];
        const run = loadFlowlockIntegration({
            history: [{ role: 'assistant', content: '继续任务' }],
            baseURI,
            onImport: specifier => imports.push(specifier),
            onSend: () => {}
        });
        await run();
        assert.deepEqual(imports, [new URL('modules/chat/chatContextPipeline.js', baseURI).href]);
        assert.ok(!imports[0].includes('/Flowlockmodules/modules/'));
    }
});

test('Flowlock admission busy rejects before reading history or sending a request', async () => {
    const calls = [];
    const continuation = loadFlowlockIntegration({
        history: [], onSend: () => calls.push('send'),
        apiOverrides: {
            topicAdmissionAcquire: async (scope, token) => {
                calls.push(['acquire', scope, token]);
                return { success: false, code: 'TOPIC_BUSY' };
            },
            getChatHistory: async () => { calls.push('read'); return []; },
        },
    });
    await assert.rejects(continuation(), error => error.code === 'TOPIC_BUSY');
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1].topicId, 'topic-1');
    assert.equal(calls[0][2], 'flowlock-request-1');
});

test('Flowlock preparation failure releases its exact admission lease', async () => {
    const calls = [];
    const continuation = loadFlowlockIntegration({
        history: [], onSend: () => calls.push('send'),
        apiOverrides: {
            topicAdmissionAcquire: async () => ({ success: true }),
            getChatHistory: async () => { throw new Error('read failed'); },
            topicAdmissionRelease: async (...args) => {
                calls.push(args);
                return { success: true };
            },
        },
    });
    await assert.rejects(continuation(), /read failed/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0].itemId, 'agent-1');
    assert.equal(calls[0][1], 'flowlock-request-1');
    assert.equal(calls[0][2].saved, true);
});

for (const mode of ['saved', 'save-rejected', 'save-threw', 'ui-failed']) {
    test(`Flowlock nonstream atomic terminal lifecycle: ${mode}`, async () => {
        const calls = [];
        const failure = new Error('terminal disk failed');
        const history = [{ id: 'original', role: 'user', content: 'question' }];
        const before = JSON.stringify(history);
        const run = loadFlowlockIntegration({
            history, onSend() {},
            onFinalized: async value => {
                calls.push(['finalized', value.messageId]);
            },
            mutationOverrides: {
                replace: async () => assert.fail('atomic Flowlock must never replace a history snapshot'),
            },
            managerOverrides: {
                loadChatHistory: async () => {
                    calls.push(['ui']);
                    if (mode === 'ui-failed') throw new Error('controlled UI failure');
                },
            },
            apiOverrides: {
                getAgentConfig: async () => ({
                    name: 'Nova', model: 'test-model', streamOutput: false, systemPrompt: 'Nova',
                }),
                topicAdmissionAcquire: async () => { calls.push(['acquire']); return { success: true }; },
                sendToVCP: async () => {
                    calls.push(['send']);
                    return { choices: [{ message: { content: 'atomic reply' } }] };
                },
                topicAdmissionPersistAssistant: async (scope, message) => {
                    calls.push(['persist', JSON.parse(JSON.stringify(scope)), JSON.parse(JSON.stringify(message))]);
                    if (mode === 'save-threw') throw failure;
                    return mode === 'save-rejected'
                        ? { success: false, error: failure.message } : { success: true };
                },
                topicAdmissionRelease: async () => { calls.push(['release']); return { success: true }; },
                topicAdmissionUncertain: async () => { calls.push(['uncertain']); return { success: true }; },
            },
        });
        if (mode.startsWith('save-')) {
            await assert.rejects(run(), /terminal disk failed/);
            assert.deepEqual(calls.map(call => call[0]), ['acquire', 'send', 'persist', 'uncertain']);
        } else {
            assert.equal((await run()).nonStreamingSaved, true);
            assert.deepEqual(calls.map(call => call[0]), ['acquire', 'send', 'persist', 'ui', 'finalized', 'release']);
            assert.equal(calls.find(call => call[0] === 'finalized')[1], 'flowlock-request-1');
        }
        const [, scope, message] = calls.find(call => call[0] === 'persist');
        assert.deepEqual(scope, { itemType: 'agent', itemId: 'agent-1', topicId: 'topic-1' });
        assert.equal(message.id, 'flowlock-request-1');
        assert.equal(message.admissionToken, 'flowlock-request-1');
        assert.equal(message.admissionTerminal, true);
        assert.equal(message.content, 'atomic reply');
        assert.equal(JSON.stringify(history), before);
    });
}

test('buildVcpChatExtensionsFromMessages forwards isPluginIntent only in single-chat and strips internal meta', () => {
    const vm = require('node:vm');
    const source = fs.readFileSync(path.join(__dirname, '..', 'modules', 'ipc', 'chatHandlers.js'), 'utf8');
    const hashStart = source.indexOf('function extractTextForHash(');
    const projectHomeIdx = source.indexOf('const PROJECT_FORGE_SERVICE', hashStart);
    const stripStart = source.indexOf('function stripInternalMessageMetadata(');
    const stripEnd = source.indexOf('function omitUnsetOptionalModelParams(');
    assert.ok(hashStart > 0 && stripStart > hashStart && stripEnd > stripStart, 'chatHandlers helper slice markers must exist');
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
