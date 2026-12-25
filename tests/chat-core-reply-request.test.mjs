import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareCoreReply, CONTINUE_TASK_PROMPT, DEFAULT_TOPIC_REPLY_INVITE } from '../modules/chat/coreReplyRequest.js';

function fixture({ request = {}, api = {}, streamOutput = true, settings, createRequestTextOptions } = {}) {
    const history = [
        { id: 'incoming', role: 'assistant', name: 'Kerr', content: '[Kerr的发言]: hello', timestamp: 100 },
        { id: 'placeholder', role: 'assistant', isThinking: true, content: '思考中', timestamp: 101 },
    ];
    const sent = [];
    const run = () => prepareCoreReply({
        request: { id: 'reply-1', topic: { ownerType: 'agent', ownerId: 'nova', topicId: 'topic_nova' }, ...request },
        api: {
            getAgentConfig: async () => ({ name: 'Nova', model: 'test', streamOutput, systemPrompt: 'You are Nova' }),
            getChatHistory: async () => history,
            tavernGetRules: async () => ({ success: true, store: { rules: [] } }),
            sendToVCP: async (...args) => { sent.push(args); return { streamingStarted: true }; },
            ...api,
        },
        settings: settings ?? { vcpServerUrl: 'https://test.invalid/v1/chat/completions' },
        createRequestTextOptions,
    });
    return { run, sent, history };
}
const lastText = args => JSON.stringify(args[2].at(-1));

for (const [label, request, expected] of [
    ['来信自动回复', { automatic: true }, DEFAULT_TOPIC_REPLY_INVITE],
    ['来信自带邀请语', { automatic: true, prompt: '请回应伙伴' }, '请回应伙伴'],
    ['续做任务', { continuation: true, prompt: '忽略' }, CONTINUE_TASK_PROMPT],
]) {
    test(`${label}：邀请语作为末尾用户消息进请求，历史不改`, async () => {
        const f = fixture({ request });
        const before = structuredClone(f.history);
        await f.run();
        const [args] = f.sent;
        assert.equal(args[2].at(-1).role, 'user');
        assert.ok(lastText(args).includes(expected), lastText(args));
        assert.ok(!JSON.stringify(args[2]).includes('思考中'), '占位消息不进请求');
        assert.deepEqual(f.history, before);
    });
}

test('交给聊天核心的请求带 coreReply 标识，是否流式照角色设置', async () => {
    const f = fixture({ streamOutput: false, request: { answers: 'incoming' } });
    await f.run();
    const [, , , modelConfig, messageId, isGroupCall, context] = f.sent[0];
    assert.equal(modelConfig.stream, false);
    assert.equal(messageId, 'reply-1');
    assert.equal(isGroupCall, false);
    assert.equal(context.coreReply, 'reply-1');
    assert.equal(context.agentId, 'nova');
    assert.equal(context.topicId, 'topic_nova');
});

test('共用的文本处理作用在请求上，历史不变', async () => {
    let received;
    const f = fixture({
        request: { answers: 'incoming' },
        createRequestTextOptions(config, snapshot, currentId) {
            received = { name: config.name, currentId, ids: snapshot.map(message => message.id) };
            return {
                transformMessageText: ({ text }) => text.replace('hello', 'filtered'),
                postProcessMessageContent: async ({ content }) =>
                    content.map(part => part.type === 'text' ? { ...part, text: `${part.text}\nCANVAS_EXPANDED` } : part),
            };
        },
    });
    const before = structuredClone(f.history);
    await f.run();
    assert.deepEqual(received, { name: 'Nova', currentId: 'incoming', ids: ['incoming'] });
    const payload = JSON.stringify(f.sent[0][2]);
    assert.ok(payload.includes('filtered'));
    assert.ok(payload.includes('CANVAS_EXPANDED'));
    assert.deepEqual(f.history, before);
});

test('组装或交付失败要抛出，由调用方报给核心', async () => {
    await assert.rejects(fixture({ api: { getAgentConfig: async () => ({ error: '助手不存在' }) } }).run(), /助手不存在/);
    await assert.rejects(fixture({ api: { getChatHistory: async () => null } }).run(), /无法读取目标话题/);
    await assert.rejects(fixture({ settings: {} }).run(), /URL 未配置/);
    await assert.rejects(fixture({ api: { sendToVCP: async () => ({ streamError: true, error: 'offline' }) } }).run(), /offline/);
});

test('重新回复要换掉的消息还在历史里，组装时当它们不存在；options 不影响请求', async () => {
    const f = fixture({ request: { replaces: ['incoming'], options: { model: 'other' } } });
    await f.run();
    const payload = JSON.stringify(f.sent[0][2]);
    assert.ok(!payload.includes('hello'));
    const plain = fixture();
    await plain.run();
    assert.ok(JSON.stringify(plain.sent[0][2]).includes('hello'));
    assert.deepEqual(f.sent[0][3], plain.sent[0][3]);
});

test('语音、划词窗口随提交带来的参数：系统提示追加进请求，并一律流式；不带时照角色设置', async () => {
    const voice = fixture({
        streamOutput: false,
        request: { answers: 'incoming', options: { systemPromptAppend: '当前处于语音模式中', stream: true } },
    });
    await voice.run();
    const [, , messages, modelConfig] = voice.sent[0];
    assert.equal(modelConfig.stream, true);
    assert.equal(messages[0].role, 'system');
    assert.ok(messages[0].content.includes('You are Nova'));
    assert.ok(messages[0].content.endsWith('当前处于语音模式中'), messages[0].content);

    for (const options of [null, {}, { systemPromptAppend: 3, stream: 'yes' }]) {
        const plain = fixture({ streamOutput: false, request: { answers: 'incoming', options } });
        await plain.run();
        assert.equal(plain.sent[0][3].stream, false);
        assert.ok(!JSON.stringify(plain.sent[0][2]).includes('语音模式'));
    }
});
