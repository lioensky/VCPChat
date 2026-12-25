'use strict';
// 新的群成员请求组装（Groupmodules/groupRequest.js）与旧路径逐字段对照。
// 旧路径：拦住 fetch，录下 groupchat.js 发出的请求体；就在那一刻用同一份历史调用新函数。
// 允许的差异只有 docs/VChat-Core-Group.md 第 3 节列为“不应照抄”的几条，每条在下面单独点名。
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

// groupchat.js 及其依赖在主进程里运行；这里只需要它们能加载。调用记录与标题总结会写盘或再发请求，换成空实现。
const inert = new Proxy(function () {}, { get: (_target, key) => (key === 'then' ? undefined : inert), apply: () => undefined });
const loadModule = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'electron') return inert;
    if (/[\\/]modelTrajectory$/.test(request)) {
        return {
            beginTrajectoryCall: () => ({ chunk() {}, finish() {} }),
            sessionKeyFromContext: () => 'session',
            sourceFromContext: value => value,
        };
    }
    if (request === './topicTitleManager') return { triggerSummarizationIfNeeded: async () => {} };
    // 游戏运行时只留下 gameHandlers 交给它们的 runAgent。
    if (request === '../game/vtrade/orchestrator') return { VTradeOrchestrator: class { constructor(options) { gameSeams.vtrade = options; } } };
    if (request === '../game/vtrade/client') return { VTradeClient: class {} };
    if (request === '../game/vtrade/window') return {};
    if (request === '../game/gameRuntime') {
        return { ...loadModule.call(this, request, parent, isMain), GameRuntime: class { constructor(options) { gameSeams.table = options; } } };
    }
    return loadModule.call(this, request, parent, isMain);
};
const gameSeams = {};
const groupChat = require('../Groupmodules/groupchat.js');
const { buildGroupSpeakerRequest } = require('../Groupmodules/groupRequest.js');
const conversationContext = require('../modules/services/conversationContext');
const { HOSTED_NATIVE_FC_RULE } = require('../modules/chat/hostedNativeFc');
const gameHandlers = require('../modules/ipc/gameHandlers.js');
gameHandlers.configureRuntime({ gameService: {}, groupChat, loadAgent: id => loadAgent(id), listAgents: async () => [] });
Module._load = loadModule;

// 画布与媒体读取两条路径共用同一个模块对象，给出固定的合成内容。
require('../modules/ipc/canvasHandlers').handleGetLatestCanvasContent = async () => ({
    content: '合成画布正文', path: 'synthetic/canvas.md', errors: '',
});
require('../modules/fileManager').getFileAsBase64 = async () => ({ success: true, base64Frames: ['QUJD'] });

const plain = value => JSON.parse(JSON.stringify(value));
const textOf = message => (Array.isArray(message.content) ? message.content[0]?.text ?? '' : message.content ?? '');
const AGENTS = {
    a1: { name: '甲', model: 'synthetic-model-a', systemPrompt: '你是合成成员甲。', temperature: '0.7', maxOutputTokens: '2048', streamOutput: true, avatarUrl: 'file:///synthetic/a1.png', avatarCalculatedColor: 'rgb(1, 2, 3)' },
    a2: { name: '乙', model: 'synthetic-model-b', temperature: 0.3, streamOutput: 'true' },
};
const loadAgent = async id => (AGENTS[id] ? { ...AGENTS[id], id } : { error: `Agent config for ${id} not found.` });
const RULES = {
    system: { id: 'r_sys', type: 'system_suffix', enabled: true, scope: 'global', content: '合成系统后缀' },
    user: { id: 'r_user', type: 'user_suffix', enabled: true, scope: 'group', content: '合成用户后缀' },
    inject: { id: 'r_inject', type: 'context_inject', enabled: true, scope: 'global', role: 'user', depth: 2, content: '合成深度注入' },
    fc: { ...HOSTED_NATIVE_FC_RULE, enabled: true, scope: 'group', functionDescription: '合成的函数说明' },
};
const textAttachment = { name: '笔记.txt', type: 'text/plain', _fileManagerData: { internalPath: 'file:///synthetic/笔记.txt', type: 'text/plain', extractedText: '合成的附件正文' } };
const imageAttachment = { name: '图.png', type: 'image/png', internalPath: 'file:///synthetic/图.png' };

let activeRules = [];

/** 在临时目录里建一个合成群，并拦住 fetch：每个旧请求到达时，用同一份历史让新函数组装一次。 */
async function fixture(t, { group, history, settings = {}, rules = [] }) {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'group-request-'));
    const settingsFile = path.join(root, 'settings.json');
    await fsp.writeFile(settingsFile, JSON.stringify({
        vcpServerUrl: 'http://127.0.0.1:9', vcpApiKey: 'synthetic-key', userName: '合成用户', ...settings,
    }));
    groupChat.initializePaths({
        APP_DATA_ROOT_IN_PROJECT: root, USER_DATA_DIR: path.join(root, 'UserData'),
        AGENT_DIR: path.join(root, 'Agents'), SETTINGS_FILE: settingsFile,
    });
    groupChat.initializeRuntimeServices({});
    activeRules = rules;
    conversationContext.initialize({
        load: owner => groupChat.getAgentGroupConfig(owner.id),
        update: (owner, mutate) => groupChat.mutateGroupConfig(owner.id, mutate),
        workspace: () => ({ workspaces: [], activeWorkspaceId: null }),
        rules: async () => ({ rules: activeRules }),
    });
    const created = await groupChat.createAgentGroup('synthetic', group);
    assert.equal(created.success, true);
    const groupId = created.agentGroup.id, topicId = created.agentGroup.topics[0].id;
    for (const message of history) await groupChat.appendGroupHistoryMessage(groupId, topicId, message);

    const records = [];
    let current = {};
    let respond = null;
    const build = (request, overrides) => buildGroupSpeakerRequest(
        { groupId, topicId, ...request }, { groupChat, loadAgent, settingsFile, ...overrides });
    const realFetch = globalThis.fetch, realLog = console.log;
    console.log = () => {};
    globalThis.fetch = async (url, options) => {
        const body = JSON.parse(options.body);
        const fresh = current && await build({ agentId: body.vcpchatExtensions.requestContext.agentId, replyId: body.requestId, ...current });
        records.push({ url, authorization: options.headers.Authorization, body, fresh });
        if (respond) return respond();
        if (!body.stream) {
            return new Response(JSON.stringify({ choices: [{ message: { content: '合成回复' } }] }), { headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: '合成回复' } }] })}\n\ndata: [DONE]\n\n`,
            { headers: { 'Content-Type': 'text/event-stream' } });
    };
    t.after(async () => {
        globalThis.fetch = realFetch;
        console.log = realLog;
        await fsp.rm(root, { recursive: true, force: true });
    });
    return {
        groupId, topicId, records, build,
        /** 只录请求，不再对照旧路径；可指定响应。 */
        recordOnly(factory = null) { current = null; respond = factory; },
        /** 旧的发言路径：与 topicAdmissionGroup.advanceGroup 交给它的内容相同。 */
        async speak(messageId) {
            const message = (await groupChat.getGroupChatHistory(groupId, topicId)).find(item => item.id === messageId);
            current = { answers: messageId };
            await groupChat.handleGroupChatMessage(groupId, topicId, {
                id: message.id,
                name: message.name,
                content: { text: typeof message._metadata?.groupRequestText === 'string' ? message._metadata.groupRequestText : message.content },
                originalUserText: message.content,
                attachments: structuredClone(message.attachments || []),
            }, () => {}, loadAgent, { committedMessageId: messageId });
        },
        /** 旧的邀请路径。 */
        async invite(agentId, options = {}) {
            current = options.invitePrompt ? { invitePrompt: options.invitePrompt } : {};
            await groupChat.handleInviteAgentToSpeak(groupId, topicId, agentId, () => {}, loadAgent, { skipSummary: true, ...options });
        },
    };
}

/** 地址、密钥与标识：新结果须能原样交给核心的 prepared（requestId == 回复标识）。 */
function assertTransport(record) {
    const { fresh, body, url, authorization } = record;
    assert.deepEqual(Object.keys(fresh).sort(), ['author', 'body', 'name', 'transport']);
    assert.deepEqual(Object.keys(fresh.transport).sort(), ['apiKey', 'interruptUrl', 'url']);
    assert.equal(fresh.transport.url, url);
    assert.equal(`Bearer ${fresh.transport.apiKey}`, authorization);
    assert.equal(fresh.transport.interruptUrl, 'http://127.0.0.1:9/v1/interrupt');
    assert.equal(fresh.body.requestId, body.requestId);
    assert.equal(fresh.body.messageId, body.requestId);
}

test('发言路径：顺序两位成员的请求体与旧路径一致，只多 max_tokens', async t => {
    const f = await fixture(t, {
        group: {
            mode: 'sequential', members: ['a1', 'a2'], groupPrompt: '合成群规：发言从简。',
            invitePrompt: '合成邀请：轮到 {{VCPChatAgentName}}。',
            enableContextMessageWindow: true, contextMessageWindowSize: 6,
        },
        settings: { enableContextSanitizer: true, contextSanitizerDepth: 1, enableVcpToolInjection: true },
        rules: [RULES.system, RULES.user, RULES.inject, RULES.fc],
        history: [
            { id: 'h0', role: 'user', name: '合成用户', content: '这条在窗口之外', timestamp: 1000 },
            { id: 'h1', role: 'user', name: '合成用户', content: '早上好', attachments: [textAttachment], timestamp: 1001 },
            { id: 'h2', role: 'assistant', name: '甲', agentId: 'a1', content: '收到。', timestamp: 1002 },
            { id: 'h3', role: 'assistant', agentId: 'a2', content: '我也在。', timestamp: 1003 },
            {
                id: 'h4', role: 'assistant', name: '甲', agentId: 'a1', content: '先查一下。查完了。', timestamp: 1004,
                assistantSegments: [
                    { content: '先查一下。' },
                    { tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'vcptools', arguments: '{}' } }] },
                    { content: '查完了。' },
                ],
            },
            { id: 'h5', role: 'user', name: '合成用户', content: '看图', attachments: [imageAttachment], timestamp: 1005 },
            { id: 'q1', role: 'user', name: '合成用户', content: '今天做什么？{{VCPChatCanvas}}', timestamp: 1006 },
        ],
    });
    await f.speak('q1');

    assert.deepEqual(f.records.map(record => record.fresh.author.agentId), ['a1', 'a2']);
    for (const record of f.records) {
        assertTransport(record);
        assert.equal(record.url, 'http://127.0.0.1:9/v1/chatvcp/completions');
        // 允许的差异（第 3 节第 1 条）：旧的发言路径不带 max_tokens，邀请路径带；新函数一律带上。
        assert.equal('max_tokens' in record.body, false);
        const { max_tokens: maxTokens, ...rest } = plain(record.fresh.body);
        assert.equal(maxTokens, record.fresh.author.agentId === 'a1' ? 2048 : undefined);
        assert.deepEqual(rest, record.body);
    }
    // 对照确实覆盖了这些分支，而不是两边都空着。
    const [first, second] = f.records.map(record => record.body);
    const texts = first.messages.map(textOf);
    assert.equal(texts.some(text => text.includes('这条在窗口之外')), false);
    assert.ok(texts[0].includes('[群聊设定]:\n合成群规：发言从简。') && texts[0].includes('合成系统后缀'));
    assert.ok(texts.includes('[乙的发言]: 我也在。'));
    assert.ok(texts.includes('[甲的发言]: 先查一下。') && texts.includes('[甲的发言]: 查完了。'));
    assert.ok(texts.some(text => text.includes('合成画布正文') && text.includes('合成用户后缀')));
    assert.ok(texts.some(text => text.includes('合成深度注入')));
    assert.ok(first.messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url')));
    assert.equal(texts.at(-1), '合成邀请：轮到 甲。');
    assert.equal(first.tools[0].function.description, '合成的函数说明');
    assert.equal(first.vcpchatExtensions.messageTimestampBindings.length > 0, true);
    assert.ok(second.messages.some(message => textOf(message) === '[甲的发言]: 合成回复'));
    assert.deepEqual(f.records[0].fresh.author, {
        agentId: 'a1', avatarUrl: 'file:///synthetic/a1.png', avatarColor: 'rgb(1, 2, 3)', model: 'synthetic-model-a', modelSource: 'agent',
    });
    assert.equal(f.records[0].fresh.name, '甲');
});

test('发言路径：触发消息的正文一律由历史重拼，不再用窗口拼好的那份', async t => {
    const rendererText = '看附件\n\n[附加文件: 窗口的写法.txt]\n合成的附件正文';
    const f = await fixture(t, {
        group: { mode: 'sequential', members: ['a1'] },
        rules: [RULES.user],
        history: [
            { id: 'h1', role: 'assistant', name: '甲', agentId: 'a1', content: '在。', timestamp: 2001 },
            {
                id: 'q1', role: 'user', name: '合成用户', content: '看附件', attachments: [textAttachment], timestamp: 2002,
                _metadata: { groupRequestText: rendererText },
            },
        ],
    });
    await f.speak('q1');
    await f.invite('a1');
    const [spoken, invited] = f.records;
    const rebuilt = '[合成用户的发言]: 看附件\n\n[附加文件: file:///synthetic/笔记.txt]\n合成的附件正文\n[/附加文件结束: 笔记.txt]';
    const at = spoken.body.messages.findIndex(message => textOf(message).includes('看附件'));
    const textAt = (body, index) => textOf(body.messages[index]);
    const tail = textAt(spoken.fresh.body, at).slice(rebuilt.length);

    // 允许的差异（第 3 节第 2 条）：同一条用户消息，旧路径在触发它的那一轮用窗口拼好的正文并加用户后缀，
    // 之后的邀请改由附件重拼且没有后缀；新函数两次都由历史重拼，后缀对最后一条用户消息生效。
    assert.equal(textAt(spoken.body, at), `[合成用户的发言]: ${rendererText}${tail}`);
    assert.equal(textAt(invited.body, at), rebuilt);
    assert.ok(tail.startsWith('\n\n') && tail.includes('合成用户后缀'));
    assert.equal(textAt(spoken.fresh.body, at), rebuilt + tail);
    assert.equal(textAt(invited.fresh.body, at), rebuilt + tail);

    // 除这一条的正文（及它的正文哈希）与 max_tokens（第 1 条）外，其余逐字段相同。
    for (const record of f.records) {
        assertTransport(record);
        const mask = body => {
            const copy = plain(body);
            delete copy.max_tokens;
            copy.messages[at].content[0].text = '';
            copy.vcpchatExtensions.messageTimestampBindings.find(binding => binding.sentMessageIndex === at).sentMessageHash = '';
            return copy;
        };
        assert.deepEqual(mask(record.fresh.body), mask(record.body));
    }
});

test('邀请路径：请求体与旧路径完全一致', async t => {
    const f = await fixture(t, {
        group: { mode: 'invite_only', members: ['a1', 'a2'], groupPrompt: '合成群规。', useUnifiedModel: true, unifiedModel: ' synthetic-unified ' },
        settings: { enableThoughtChainInjection: true },
        rules: [RULES.system, RULES.inject, RULES.fc],
        history: [
            { id: 'h1', role: 'user', name: '合成用户', content: '早上好 {{VCPChatCanvas}}', attachments: [textAttachment, imageAttachment], timestamp: 3001 },
            { id: 'h2', role: 'assistant', name: '乙', agentId: 'a2', content: '[乙的发言]: 自带标记头的旧消息', timestamp: 3002 },
            { id: 'h3', role: 'user', name: '合成用户', content: '继续 {{VCPChatCanvas}}' },
        ],
    });
    await f.invite('a1');
    await f.invite('a2');
    for (const record of f.records) {
        assertTransport(record);
        assert.equal(record.url, 'http://127.0.0.1:9/v1/chat/completions');
        assert.deepEqual(plain(record.fresh.body), record.body);
        assert.equal(record.body.model, 'synthetic-unified');
        assert.equal(record.fresh.author.modelSource, 'group_unified');
    }
    assert.equal(f.records[0].body.max_tokens, 2048);
    assert.equal(f.records[0].body.stream, true);
    const texts = f.records[1].body.messages.map(textOf);
    // Canvas 占位符只替换最后一条用户消息（第 3 节第 3 条采用的就是邀请路径的做法）。
    assert.ok(texts.some(text => text.startsWith('[合成用户的发言]: 早上好 {{VCPChatCanvas}}')));
    assert.ok(texts.some(text => text.includes('继续 \n[Canvas Content]\n合成画布正文')));
    assert.ok(texts.includes('[乙的发言]: 自带标记头的旧消息'));
    assert.ok(texts.includes('[甲的发言]: 合成回复'));
});

test('邀请路径：发言者名字的兜底与失败回复的处理按第 3 节改正', async t => {
    const f = await fixture(t, {
        group: { mode: 'invite_only', members: ['a1', 'a2'] },
        history: [
            { id: 'h1', role: 'user', name: '合成用户', content: '有人吗', timestamp: 4001 },
            { id: 'h2', role: 'assistant', agentId: 'a2', content: '没写名字的旧回复', timestamp: 4002 },
            { id: 'h3', role: 'assistant', name: '乙', agentId: 'a2', content: '[系统错误] 上游 502', finishReason: 'failed', timestamp: 4003 },
            { id: 'h4', role: 'assistant', name: '乙', agentId: 'a2', content: '说到一半\n\n> [!WARNING]\n> **流式响应中断**: 上游 502。已保存已接收的部分内容。', finishReason: 'failed', timestamp: 4004 },
        ],
    });
    await f.invite('a1');
    const [{ body, fresh }] = f.records;
    const old = plain(body);
    // 允许的差异（第 3 节第 4 条）：旧的邀请路径读历史里不存在的 agentName，落到“AI”；新函数用成员配置里的名字。
    const unnamed = old.messages.findIndex(message => textOf(message) === '[AI的发言]: 没写名字的旧回复');
    assert.notEqual(unnamed, -1);
    old.messages[unnamed].content[0].text = '[乙的发言]: 没写名字的旧回复';
    // 允许的差异（第 3 节第 5 条）：失败且没有正文的回复不再以“[乙的发言]: [系统错误] …”进入其他成员的上下文；
    // 失败但留有正文的照常保留。
    const failed = old.messages.findIndex(message => textOf(message) === '[乙的发言]: [系统错误] 上游 502');
    assert.notEqual(failed, -1);
    old.messages.splice(failed, 1);
    assert.ok(old.messages.some(message => textOf(message).startsWith('[乙的发言]: 说到一半')));

    // 这两处改动了正文与位置，时间戳绑定随之重算；其余逐字段相同。
    const { vcpchatExtensions: oldExtensions, ...oldRest } = old;
    const { vcpchatExtensions: freshExtensions, ...freshRest } = plain(fresh.body);
    assert.deepEqual(freshRest, oldRest);
    assert.deepEqual(freshExtensions.requestContext, oldExtensions.requestContext);
    assert.deepEqual(freshExtensions.messageTimestampBindings.map(binding => binding.messageId), ['h1', 'h2', 'h4']);
    assert.deepEqual(
        freshExtensions.messageTimestampBindings.find(binding => binding.messageId === 'h1'),
        oldExtensions.messageTimestampBindings.find(binding => binding.messageId === 'h1'));
});

test('游戏：私有邀请与规则进请求，不挂原生函数调用，不加用户后缀，与旧路径一致', async t => {
    const f = await fixture(t, {
        group: { mode: 'game', members: ['a1'], groupPrompt: '合成牌桌。', modeSettings: { game: { gameTypeId: 'doudizhu' } } },
        rules: [RULES.system, RULES.user, RULES.fc],
        history: [{ id: 'e1', role: 'user', name: '游戏事件', content: '合成公开事件', timestamp: 5001 }],
    });
    await f.invite('a1', { invitePrompt: '合成私有手牌 {{VCPChatAgentName}}' });
    const [record] = f.records;
    assertTransport(record);
    assert.deepEqual(plain(record.fresh.body), record.body);
    assert.equal('tools' in record.body, false);
    assert.ok(record.body.messages[0].content.includes('[斗地主规则]:'));
    assert.equal(record.body.messages.at(-2).content[0].text, '[游戏事件的发言]: 合成公开事件');
    assert.equal(record.body.messages.at(-1).content[0].text, '合成私有手牌 甲');
    await assert.rejects(f.build({ agentId: 'a1', replyId: 'reply_game' }), /游戏决策只能由对局运行时提供私有邀请/);

    // 游戏按座位改写成员配置：只换这一次的读取方法。
    const seat = await f.build({ agentId: 'a1', replyId: 'reply_seat', invitePrompt: '合成私有手牌' }, {
        loadAgent: async id => ({ ...await loadAgent(id), model: 'synthetic-seat-model', maxOutputTokens: 512 }),
    });
    assert.equal(seat.body.model, 'synthetic-seat-model');
    assert.equal(seat.body.max_tokens, 512);
    assert.equal(seat.body.requestId, 'reply_seat');
});

test('组装不了时说明原因，由调用方报给核心', async t => {
    const f = await fixture(t, {
        group: { mode: 'invite_only', members: ['a1', 'a3'] },
        history: [{ id: 'h1', role: 'user', name: '合成用户', content: '在吗', timestamp: 6001 }],
    });
    AGENTS.a3 = { name: '丙' };
    t.after(() => { delete AGENTS.a3; });
    await assert.rejects(f.build({ agentId: 'a3', replyId: 'reply_1' }), /当前成员未配置模型/);
    await assert.rejects(f.build({ agentId: 'missing', replyId: 'reply_1' }), /未找到成员 missing 的配置/);
    await assert.rejects(f.build({ agentId: 'a1' }), /群聊请求缺少 replyId/);
    await assert.rejects(buildGroupSpeakerRequest({ groupId: f.groupId, topicId: 'gone', agentId: 'a1', replyId: 'reply_1' },
        { groupChat, loadAgent }), /目标群聊话题或历史已不存在/);
    // 没有另给设置文件时，按数据根目录的固定位置找到它。
    const derived = await buildGroupSpeakerRequest({ groupId: f.groupId, topicId: f.topicId, agentId: 'a1', replyId: 'reply_2' }, { groupChat, loadAgent });
    assert.equal(derived.transport.apiKey, 'synthetic-key');
    assert.equal(derived.body.messages.at(-1).name, '合成用户');
    assert.equal(f.records.length, 0);
});

test('游戏：gameHandlers 用同一个组装函数自己发一次请求，不经邀请路径，不写历史', async t => {
    const f = await fixture(t, {
        group: { mode: 'game', members: ['a1', 'a2'], modeSettings: { game: { gameTypeId: 'vtrade-duel' } } },
        history: [{ id: 'e1', role: 'user', name: '游戏事件', content: '合成公开事件', timestamp: 7001 }],
    });
    const invited = groupChat.handleInviteAgentToSpeak;
    groupChat.handleInviteAgentToSpeak = async () => { throw new Error('游戏不应再经过邀请路径'); };
    t.after(() => { groupChat.handleInviteAgentToSpeak = invited; });
    f.recordOnly();
    const decision = { groupId: f.groupId, topicId: f.topicId, invitePrompt: '合成私有邀请' };
    const before = await groupChat.getGroupChatHistory(f.groupId, f.topicId);

    await gameSeams.vtrade.runAgent({ ...decision, agentId: 'a1' });
    // 斗地主按座位换模型并限制输出上限，其他成员的配置不动。
    await gameSeams.table.runAgent({ ...decision, agentId: 'a2', model: 'synthetic-seat-model' });
    const [first, seat] = f.records.map(record => record.body);
    assert.equal(first.model, 'synthetic-model-a');
    assert.equal(first.max_tokens, 2048);
    assert.equal(first.messages.at(-1).content[0].text, '合成私有邀请');
    assert.match(first.requestId, /^msg_group_invited_/);
    assert.equal(seat.model, 'synthetic-seat-model');
    assert.equal(seat.max_tokens, gameHandlers.GAME_TURN_MAX_OUTPUT_TOKENS);
    assert.equal(seat.vcpchatExtensions.requestContext.agentId, 'a2');
    assert.deepEqual(await groupChat.getGroupChatHistory(f.groupId, f.topicId), before);

    // 请求失败时抛出原因，对局随之暂停。
    f.recordOnly(() => new Response(JSON.stringify({ error: { message: '合成限流', status: 429 } }), { status: 429 }));
    await assert.rejects(gameSeams.vtrade.runAgent({ ...decision, agentId: 'a1' }), /HTTP 429：合成限流/);
    f.recordOnly(() => new Response(`data: ${JSON.stringify({ error: { message: '合成流内错误' } })}\n\ndata: [DONE]\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } }));
    await assert.rejects(gameSeams.vtrade.runAgent({ ...decision, agentId: 'a1' }), /合成流内错误/);
    await assert.rejects(gameSeams.vtrade.runAgent({ ...decision, agentId: 'a1', invitePrompt: '' }), /游戏决策只能由对局运行时提供私有邀请/);
    assert.deepEqual(await groupChat.getGroupChatHistory(f.groupId, f.topicId), before);
});
