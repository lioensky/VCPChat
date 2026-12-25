'use strict';
// 请求体加工（modules/chat/chatRequestBody.js）的单元测试。期望值都是手写的，不经被测代码算出；
// 主窗口单聊的整条链路另有 tests/core-request-fixtures.test.mjs 逐字节验收。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { normalizeRequestMessages, buildChatRequestBody } = require('../modules/chat/chatRequestBody.js');

const quiet = async run => {
    const saved = { log: console.log, warn: console.warn, error: console.error };
    console.log = console.warn = console.error = () => {};
    try { return await run(); } finally { Object.assign(console, saved); }
};

test('normalizeRequestMessages keeps only API fields and settles content shapes', async () => {
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } };
    const out = await quiet(() => normalizeRequestMessages([
        { role: 'system', content: 'S', attachments: [1], isThinking: true, id: 'm1' },
        { role: 'user', content: [{ type: 'text', text: '只有一段' }] },
        { role: 'user', content: [{ type: 'text', text: '图' }, image], name: 'n', __vcpContextCheckpoint: true },
        { role: 'assistant', content: { text: 42 }, tool_calls: [{ id: 'c' }], __vcpContextCheckpoint: true },
        { role: 'tool', content: { a: 1 }, tool_call_id: 'c', __vcpchatTimestampMeta: { messageId: 'x', timestamp: 1 } },
        { role: 'user', content: 7 },
        null,
    ]));
    assert.deepEqual(out, [
        { role: 'system', content: 'S' },
        { role: 'user', content: '只有一段' },
        { role: 'user', content: [{ type: 'text', text: '图' }, image], name: 'n', __vcpContextCheckpoint: true },
        // 压缩快照的标记只认 user
        { role: 'assistant', content: '42', tool_calls: [{ id: 'c' }] },
        { role: 'tool', content: '{"a":1}', tool_call_id: 'c', __vcpchatTimestampMeta: { messageId: 'x', timestamp: 1 } },
        { role: 'user', content: '7' },
        { role: 'system', content: '[Invalid message]' },
    ]);
});

test('buildChatRequestBody produces the exact body for a single chat request', async () => {
    const hash = text => `sha256:${crypto.createHash('sha256').update(text, 'utf8').digest('hex')}`;
    const stamp = Date.UTC(2026, 0, 2, 3, 4, 5);
    const answer = '结论';
    const input = [
        { role: 'system', content: '系统' },
        { role: 'user', content: '问', __vcpchatTimestampMeta: { messageId: 'u1', timestamp: stamp } },
        {
            role: 'assistant',
            content: `[--- VCP元思考链: "x" ---]\n想\n[--- 元思考链结束 ---]\n${answer}`,
            __vcpchatTimestampMeta: { messageId: 'a1', timestamp: stamp + 1000, isPluginIntent: true, speakerName: '砚' },
        },
    ];
    const { body, modelConfig, messages } = await quiet(() => buildChatRequestBody({
        messages: input,
        modelConfig: { model: 'm', temperature: '', max_tokens: null, top_p: 0.5, top_k: NaN, stream: 'yes' },
        requestId: 'req-1',
        context: { agentId: 'yan', agentName: '砚', topicId: 't1', hostedNativeFc: true, coreReply: 'req-1' },
        settings: {},
        getMusicState: () => ({ musicWindow: null, currentSongInfo: { title: '曲', artist: '人', album: '' } }),
        appDataRoot: 'unused',
    }));
    assert.deepEqual(modelConfig, { model: 'm', top_p: 0.5, stream: 'yes' });
    assert.equal(messages, body.messages);
    assert.equal(JSON.stringify(body), JSON.stringify({
        messages: [
            { role: 'system', content: '系统\n\n[当前播放音乐：曲 - 人 (未知专辑)]' },
            { role: 'user', content: '问' },
            { role: 'assistant', content: answer },
        ],
        model: 'm', top_p: 0.5, stream: false, requestId: 'req-1',
        vcpchatExtensions: {
            schemaVersion: 1,
            messageMetadataMode: 'hash_only',
            messageTimestampBindings: [
                { messageId: 'u1', role: 'user', timestamp: stamp, timestampIso: '2026-01-02T03:04:05.000Z', source: 'client_history', sentMessageHash: hash('问'), sentMessageIndex: 1 },
                { messageId: 'a1', role: 'assistant', timestamp: stamp + 1000, timestampIso: '2026-01-02T03:04:06.000Z', source: 'client_history', sentMessageHash: hash(answer), sentMessageIndex: 2, isPluginIntent: true, speakerName: '砚' },
            ],
            requestContext: { requestId: 'req-1', agentId: 'yan', agentName: '砚', topicId: 't1', ownerType: 'agent', isGroupMessage: false },
            hostedNativeFc: 'vcptools-v1',
        },
        tools: [{ type: 'function', function: {
            name: 'vcptools',
            description: 'Call one server-managed VCP tool per call. Supply tool_name, optional command and its parameters as top-level arguments, or JEV as a string for semantic routing. Parallel independent calls are supported. Do not duplicate the same call as a VCP text block.',
            strict: false, parameters: { type: 'object', additionalProperties: true },
        } }],
        tool_choice: 'auto',
    }));
});

test('settings decide what is stripped; a checkpoint is never touched', async () => {
    const chain = '[--- VCP元思考链 ---]\n想\n[--- 元思考链结束 ---]\n答';
    const build = settings => quiet(() => buildChatRequestBody({
        messages: [
            { role: 'user', content: chain, __vcpContextCheckpoint: true },
            { role: 'assistant', content: chain },
            { role: 'user', content: [{ type: 'text', text: chain }, { type: 'image_url', image_url: { url: 'u' } }] },
        ],
        modelConfig: { model: 'm', stream: true }, requestId: 'r', settings,
    }));
    const off = (await build({})).body;
    assert.deepEqual(off.messages, [
        { role: 'user', content: chain },
        { role: 'assistant', content: '答' },
        { role: 'user', content: [{ type: 'text', text: '答' }, { type: 'image_url', image_url: { url: 'u' } }] },
    ]);
    assert.equal(off.stream, true);
    // 没有话题、没有时间戳时不带扩展字段
    assert.equal(Object.hasOwn(off, 'vcpchatExtensions'), false);
    const on = (await build({ enableThoughtChainInjection: true })).body;
    assert.equal(on.messages[1].content, chain);
});

test('group calls get neither plugin intent nor native function calling', async () => {
    const { body } = await quiet(() => buildChatRequestBody({
        messages: [{ role: 'assistant', content: 'a', __vcpchatTimestampMeta: { messageId: 'a1', timestamp: 5, isPluginIntent: true } }],
        modelConfig: { model: 'm' }, requestId: 'g1', isGroupCall: true,
        context: { agentId: 'yan', topicId: 't', hostedNativeFc: true },
    }));
    assert.equal(Object.hasOwn(body.vcpchatExtensions.messageTimestampBindings[0], 'isPluginIntent'), false);
    assert.equal(Object.hasOwn(body, 'tools'), false);
});

test('music control puts the playlist above and the controller below the system prompt', async t => {
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'vcp-request-body-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { body } = await quiet(() => buildChatRequestBody({
        messages: [{ role: 'user', content: 'q' }],
        modelConfig: { model: 'm' }, requestId: 'r',
        settings: { agentMusicControl: true, musicInfoInjectionEnabled: false },
        getMusicState: () => ({ musicWindow: null, currentSongInfo: { title: 't', artist: 'a' } }),
        appDataRoot: dir, // 没有 songlist.json：只剩点歌权限
    }));
    assert.deepEqual(body.messages, [{ role: 'system', content: '点歌台{{VCPMusicController}}' }, { role: 'user', content: 'q' }]);
});

test('chatHandlers no longer carries its own copy of the body code', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'modules', 'ipc', 'chatHandlers.js'), 'utf8');
    for (const gone of ['stripThoughtChains', 'VCPMusicController', 'applyHostedNativeFc', 'backgroundTransport', 'backgroundSignal', 'messageTimestampBindings']) {
        assert.equal(source.includes(gone), false, gone);
    }
    assert.equal(source.match(/buildChatRequestBody\(/g).length, 1);
});
