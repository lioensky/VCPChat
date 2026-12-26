'use strict';
// 群成员请求体的验收夹具：生成合成输入，并用 JS 的 buildGroupSpeakerRequest 录下它给出的请求体。
// 核心（core/context/group.rs）对着这些夹具逐字节验收；JS 这份组装只剩游戏对局在用，改了它要重录并对照。
// 用法（Windows，路径写法随平台）：node tests/core-request/record-group-fixtures.cjs [夹具名…]
// 内容都是编的，不含任何真实数据。每份夹具在单独的进程里录：规则仓库等模块有按文件时间的缓存。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

const OUT = path.join(__dirname, 'group-fixtures');
const VROOT = 'H:\\VCPChat\\AppData'; // 写进请求体的数据目录：固定的虚拟路径，读文件时映射到夹具目录
const GROUP = 'group_reading';
const TOPIC = 'group_topic_1790000000000';
const T0 = 1790000100000;
const at = n => T0 + n * 60000;
const NOW = 1790003723456; // 录制时的“现在”
const REPLY = 'reply_0123456789abcdef0123456789abcdef';

const user = (n, content, extra = {}) => ({ role: 'user', name: '阿澈', content, timestamp: at(n), id: `msg_u${n}`, ...extra });
const said = (n, agentId, name, content, extra = {}) => ({
    role: 'assistant', name, agentId, content, timestamp: at(n), id: `msg_a${n}`,
    isGroupMessage: true, groupId: GROUP, topicId: TOPIC, avatarUrl: null, avatarColor: null, isThinking: false, finishReason: 'completed', ...extra,
});
const lin = (n, content, extra) => said(n, 'agent_lin', '林', content, extra);
const qiao = (n, content, extra) => said(n, 'agent_qiao', '乔', content, extra);

const AGENTS = {
    agent_lin: { name: '林', systemPrompt: '你是林，一位说话简短的图书管理员。', model: 'demo-model-1', temperature: 0.7, maxOutputTokens: 4096, streamOutput: true, avatarCalculatedColor: '#5a7d9a' },
    agent_qiao: { name: '乔', systemPrompt: '你是乔，负责采购新书。', model: ' demo-model-2 ', temperature: '0.35', maxOutputTokens: '2048', streamOutput: 'false' },
};
const group = (extra = {}) => ({
    id: GROUP, name: '读书会', avatar: null, members: ['agent_lin', 'agent_qiao'], mode: 'sequential',
    memberTags: {}, groupPrompt: '', invitePrompt: '', useUnifiedModel: false, unifiedModel: '',
    createdAt: 1790000000000, topics: [{ id: TOPIC, name: '主要群聊', createdAt: 1790000000000 }], ...extra,
});
const settings = (extra = {}) => ({ userName: '阿澈', vcpServerUrl: 'http://127.0.0.1:6005', vcpApiKey: 'fixture-key', ...extra });
const chat = [
    user(0, '这个月读哪一本？'),
    lin(1, '《海边的图书馆》还有两册在架。'),
    qiao(2, '新到的《雾中灯塔》也可以。'),
    user(3, '那就《雾中灯塔》，谁来带读？'),
];

const HASH = c => c.repeat(64);
const stored = (name, type, c, ext, data = {}) => {
    const internalPath = `file:///H:/VCPChat/AppData/UserData/attachments/${HASH(c)}.${ext}`;
    return { type, src: internalPath, name, size: 2048, _fileManagerData: { id: `att_${c}`, name, internalFileName: `${HASH(c)}.${ext}`, internalPath, type, size: 2048, hash: HASH(c), ...data } };
};
const rule = (id, type, content, extra = {}) => ({ id, name: id, type, content, enabled: true, scope: 'global', wrap: true, ...extra });
const batch = (id, text) => `<<<[VCP_TOOL_BATCH_START:${id}]>>>\n${text}\n<<<[VCP_TOOL_BATCH_END:${id}]>>>`;
const receipt = (id, text) => `\n<<<[ROLE_DIVIDE_USER]>>>\n${batch(id, text)}\n<<<[END_ROLE_DIVIDE_USER]>>>\n`;
const call = (id, name) => ({ id, type: 'function', function: { name: 'vcptools', arguments: JSON.stringify({ tool_name: name }) } });
const chain = '[--- VCP元思考链: "带读安排" ---]\n先看谁有空。\n[--- 元思考链结束 ---]\n';
const html = '<div class="card"><h3>带读安排</h3><p>由 <strong>乔</strong> 带读。</p><ul><li>周三</li><li>周五</li></ul></div>';

const fixtures = {};
function add(name, description, covers, parts) {
    fixtures[name] = { description, covers, ...parts };
}

add('sequential-plain', '顺序发言的群：成员设定、历史里的发言前缀、默认邀请指令、时间绑定、作者信息。', ['sequential', 'default invite', 'timestamps', 'author'], {
    history: chat, request: { speaker: 'agent_lin', answers: 'msg_u3' },
});

add('second-member-params', '另一位成员：模型两端有空白、温度与输出上限是字符串、非流式。', ['member model', 'string params', 'non-stream'], {
    group: group({ mode: 'naturerandom', memberTags: { agent_lin: '馆藏,借阅', agent_qiao: '采购,新书' }, modeSettings: { naturerandom: { tagMatchMode: 'natural', memberTags: { agent_qiao: '采购' } } } }),
    history: [...chat, lin(4, '我来带读前半本。')], request: { speaker: 'agent_qiao', answers: 'msg_u3' },
});

add('invite-prompt-group', '群配置的邀请指令：成员名占位符出现两次，成员名里带 $& 与 $$（替换串的特殊写法）。', ['group invite prompt', 'agent name placeholder', 'replacement patterns'], {
    group: group({ mode: 'invite_only', invitePrompt: '请 {{VCPChatAgentName}} 发言。{{VCPChatAgentName}}，轮到你了。' }),
    agents: { ...AGENTS, agent_lin: { ...AGENTS.agent_lin, name: '林$&与$$' } },
    history: chat, request: { speaker: 'agent_lin', invited: true },
});

add('invite-prompt-submitted', '提交带来的邀请指令优先于群配置的；没有要回应的消息。', ['submitted prompt', 'no answers'], {
    group: group({ mode: 'invite_only', invitePrompt: '（群配置的邀请，不该出现）' }),
    history: chat, request: { speaker: 'agent_qiao', prompt: '请 {{VCPChatAgentName}} 只用一句话总结。', invited: true },
});

add('group-prompt', '群设定接在成员设定后；没有设定的成员用“你是某某。”。', ['group prompt', 'fallback system prompt'], {
    group: group({ groupPrompt: '这是图书馆的读书会，发言请简短。' }),
    agents: { ...AGENTS, agent_qiao: { name: '乔', model: 'demo-model-2', temperature: 0.2 } },
    history: chat, request: { speaker: 'agent_qiao', answers: 'msg_u3' },
});

add('session-watcher', '群设定里的会话监视占位符（出现两次）：历史文件的路径、修改时间、大小、条数与此刻的时间。', ['session watcher placeholder'], {
    group: group({ groupPrompt: '当前会话：{{VCPChatGroupSessionWatcher}}\n再给一遍：{{VCPChatGroupSessionWatcher}}' }),
    history: chat, request: { speaker: 'agent_lin', answers: 'msg_u3' },
    // 修改时间带小数毫秒；“现在”取在东八区零点刚过。
    runtime: { now: 1790006400789, historyMtimeMs: 1790000400123.6 },
});

add('unified-model', '群统一模型取代成员各自的模型。', ['unified model'], {
    group: group({ useUnifiedModel: true, unifiedModel: '  unified-model-9 ' }),
    history: chat, request: { speaker: 'agent_qiao', answers: 'msg_u3' },
});

add('answers-named-sender', '要回应的消息带着名字（别处来信）：没写名字的用户发言与邀请指令都用它。', ['answers name', 'user name'], {
    history: [
        { role: 'user', content: '没写名字的一条。', timestamp: at(0), id: 'msg_u0' },
        lin(1, '收到。'),
        { role: 'user', name: '隔壁的老周', content: '借我一本推理小说。', timestamp: at(2), id: 'msg_mail' },
    ],
    request: { speaker: 'agent_lin', answers: 'msg_mail' },
});

add('attachments-text', '附件写成文字说明：文本、扫描版 PDF、音频、视频、图片、无法预览、没有类型、隐藏的、元数据在顶层的。', ['attachment text', 'hidden attachment', 'pdf frames'], {
    history: [
        user(0, '这些是资料。', { attachments: [
            stored('规则.txt', 'text/plain', 'a', 'txt', { extractedText: '第一条 每人限借三册。' }),
            stored('借阅单.pdf', 'application/pdf', 'b', 'pdf', { imageFrames: ['RlJBTUUx', 'RlJBTUUy'], extractedText: '（扫描页）' }),
            { ...stored('草稿.txt', 'text/plain', 'c', 'txt', { extractedText: '不要看' }), hiddenInContext: true },
            stored('馆藏.zip', 'application/zip', 'd', 'zip'),
            { name: '没有类型.bin', src: 'file:///H:/x/没有类型.bin' },
            { name: '顶层.md', type: 'text/markdown', localPath: 'D:\\Notes\\顶层.md', extractedText: '顶层的正文' },
            null,
        ] }),
        lin(1, '看到了。', { attachments: [{ name: '回执.txt', type: 'text/plain', extractedText: '   ' }] }),
        user(2, { text: '对象形式的正文' }, { attachments: [
            stored('留言.mp3', 'audio/mpeg', 'e', 'mp3'), stored('录像.mp4', 'video/mp4', 'f', 'mp4'), stored('封面.png', 'image/png', '1', 'png'),
            { type: 'application/pdf', name: '顶层扫描.pdf', imageFrames: ['VE9Q'] },
        ] }),
    ],
    request: { speaker: 'agent_lin', answers: 'msg_u2' },
    runtime: { media: {} },
});

add('attachments-media', '图片、音频、视频读成原文件的 base64（不重编码，类型照附件写的）；读不到的跳过；不是 file:// 的不读。', ['media attachments', 'unreadable media'], {
    history: [
        user(0, '封面和录音。', { attachments: [
            stored('封面.png', 'image/png', 'a', 'png'),
            stored('留言.mp3', 'audio/mpeg', 'b', 'mp3'),
            stored('丢失.jpg', 'image/jpeg', 'c', 'jpg'),
            { type: 'image/webp', name: '本机.webp', localPath: 'D:\\Pictures\\本机.webp' },
            { type: 'video/mp4', name: '顶层.mp4', internalPath: 'file:///H:/VCPChat/AppData/UserData/attachments/top.mp4' },
        ] }),
        lin(1, '这是我画的。', { attachments: [stored('手绘.gif', 'image/gif', 'd', 'gif')] }),
        user(2, '好看。'),
    ],
    request: { speaker: 'agent_qiao', answers: 'msg_u2' },
    runtime: { media: {
        [`file:///H:/VCPChat/AppData/UserData/attachments/${HASH('a')}.png`]: 'iVBORw0KGgoAAAANSUhEUg==',
        [`file:///H:/VCPChat/AppData/UserData/attachments/${HASH('b')}.mp3`]: 'SUQzBAAAAAAAI1RTU0U=',
        'file:///H:/VCPChat/AppData/UserData/attachments/top.mp4': 'AAAAIGZ0eXBpc29t',
        [`file:///H:/VCPChat/AppData/UserData/attachments/${HASH('d')}.gif`]: 'R0lGODlhAQABAAAAACw=',
    } },
});

const live = (name, data) => ({ type: data.type || 'text/plain', name, src: data.sourcePath, isLiveReference: true, _fileManagerData: { name, isLiveReference: true, ...data } });
add('live-references', '实时引用：在线、源文件失踪（有与没有旧快照）、二进制、超大、标记只在顶层的。', ['live reference'], {
    history: [
        user(0, '按这些文件来。', { attachments: [
            live('书单.md', { type: 'text/markdown', liveSource: 'workspace', sourcePath: 'D:\\Books\\书单.md', workspaceRef: { alias: 'Books', relPath: '书单.md' }, extractedText: '（旧内容）' }),
            live('便签.txt', { liveSource: 'external', sourcePath: 'D:\\Notes\\便签.txt', extractedText: '周五前还书' }),
            live('丢了.txt', { sourcePath: 'D:\\Notes\\丢了.txt' }),
            live('索引.db', { liveSource: 'workspace', sourcePath: 'D:\\Books\\索引.db', workspaceRef: { alias: 'Books' }, binarySkipped: true }),
            live('全集.txt', { sourcePath: 'D:\\Books\\全集.txt', oversizePathOnly: true }),
            { type: 'text/plain', name: '顶层.txt', internalPath: 'D:\\Notes\\顶层.txt', isLiveReference: true, extractedText: '顶层的旧快照' },
        ] }),
    ],
    request: { speaker: 'agent_lin', answers: 'msg_u0' },
    runtime: { liveReferences: {
        'D:\\Books\\书单.md': { status: 'live', text: '# 书单\n- 雾中灯塔', resolvedPath: 'D:\\Books\\书单.md' },
        'D:\\Notes\\便签.txt': { status: 'missing', text: null, resolvedPath: 'D:\\Notes\\便签.txt' },
        'D:\\Notes\\丢了.txt': { status: 'missing', text: null, resolvedPath: null },
        'D:\\Notes\\顶层.txt': { status: 'live', text: null, resolvedPath: 'D:\\Notes\\顶层.txt' },
    } },
});

add('hosted-segments', '分段保存的原生调用展开为多轮：正文带前缀、回执是用户消息；带附件的、分段与正文对不上的、展开后没有内容的。', ['hosted native calls', 'segments'], {
    history: [
        user(0, '查一下馆藏。'),
        lin(1, `我查一下。${receipt('b1', '结果：两册在架')}在架两册。${receipt('b2', '预约成功')}`, {
            assistantSegments: [
                { content: '我查一下。' }, { tool_calls: [call('c1', 'BookSearch')] },
                { content: `${receipt('b1', '结果：两册在架')}在架两册。`, }, { tool_calls: [call('c2', 'Reserve')] },
                { content: receipt('b2', '预约成功'), receipt: true },
            ],
            attachments: [stored('截图.png', 'image/png', 'a', 'png'), stored('清单.txt', 'text/plain', 'b', 'txt', { extractedText: '清单正文' })],
        }),
        qiao(2, '改过的正文', { assistantSegments: [{ content: '原来的正文' }] }),
        lin(3, `${receipt('b3', '只有回执')}`, { assistantSegments: [{ tool_calls: [call('c3', 'Ping')] }, { content: receipt('b3', '只有回执') }] }),
        qiao(4, '[乔的发言]: 我自己带了前缀。', { assistantSegments: [{ content: '[乔的发言]: 我自己带了前缀。' }] }),
        user(5, '好。'),
    ],
    request: { speaker: 'agent_qiao', answers: 'msg_u5' },
    runtime: { media: { [`file:///H:/VCPChat/AppData/UserData/attachments/${HASH('a')}.png`]: 'iVBORw0KGgo=' } },
});

add('context-window', '群的上下文窗口只留最近几条；失败且没有正文的回复不进上下文。', ['context window', 'failed reply skipped'], {
    group: group({ enableContextMessageWindow: true, contextMessageWindowSize: '4' }),
    history: [
        ...chat,
        lin(4, '[系统错误] 上游没有回应', { finishReason: 'failed' }),
        qiao(5, '[系统错误] 这是正常说出来的话'),
        lin(6, '[系统错误] 带分段的失败回复', { finishReason: 'failed', assistantSegments: [{ content: '[系统错误] 带分段的失败回复' }] }),
        user(7, '还有人吗？'),
    ],
    request: { speaker: 'agent_qiao', answers: 'msg_u7' },
});

const tavernUser = {
    version: 3,
    rules: [
        rule('u_sys', 'system_suffix', '回答时不要使用表情符号。', { order: 2 }),
        rule('u_sys_group', 'system_suffix', '群聊里每次只说一段。', { scope: 'group', wrap: false, order: 1 }),
        rule('u_sys_agent', 'system_suffix', '（只对单聊，不该出现）', { scope: 'agent' }),
        rule('u_user', 'user_suffix', '请点名回答。', { scope: 'group' }),
        rule('u_user_off', 'user_suffix', '（停用，不该出现）', { enabled: false }),
        rule('u_ctx_deep', 'context_inject', '提醒：读书会每周三。', { wrap: false, role: 'assistant', depth: 3 }),
        rule('u_ctx_end', 'context_inject', '提醒：发言前先看上一位说了什么。', { depth: 0 }),
        rule('u_ctx_far', 'context_inject', '提醒：很深的一条。', { depth: 99, scope: 'group' }),
    ],
    officialOverrides: { o_sys: { enabled: true } },
};
const tavernOfficial = { version: 3, rules: [rule('o_sys', 'system_suffix', '官方预置：保持礼貌。', { enabled: false, builtinKey: 'o_sys' })] };
add('tavern-rules', '高级回复规则在群聊里：系统后缀、最后一条用户发言的后缀、按楼层深度注入；只对单聊的规则不生效。', ['tavern system suffix', 'tavern user suffix', 'tavern context inject'], {
    history: chat, request: { speaker: 'agent_lin', answers: 'msg_u3' },
    tavern: { user: tavernUser, official: tavernOfficial },
});

add('tavern-system-floor', '历史里有系统角色的消息：有开着的深度注入规则时它们被排到最前；群会话的开关盖过全局开关。', ['system role in history', 'conversation overrides'], {
    group: group({ conversationOverrides: { rules: { 'user:u_sys': false, 'user:u_user_off': true, 'official:o_sys': false } } }),
    history: [
        user(0, '开始吧。'),
        { role: 'system', content: '（系统记录）乔加入了群聊。', timestamp: at(1), id: 'msg_s1' },
        lin(2, '欢迎。'),
        user(3, '请大家自我介绍。'),
    ],
    request: { speaker: 'agent_qiao', answers: 'msg_u3' },
    tavern: { user: tavernUser, official: tavernOfficial },
});

add('native-fc-group', '原生函数调用的开关作用于群聊：请求体带 tools、tool_choice 与扩展标记。', ['hosted native fc'], {
    history: chat, request: { speaker: 'agent_lin', answers: 'msg_u3' },
    tavern: { user: { version: 3, rules: [], officialOverrides: {}, hostedNativeFcEnabled: true, hostedNativeFcScope: 'group', hostedNativeFcDescription: '  需要查询馆藏时调用。  ' } },
});

add('native-fc-agent-scope', '原生函数调用只对单聊开着：群聊请求不带；全局范围的开关被群会话关掉。', ['hosted native fc off'], {
    history: chat, request: { speaker: 'agent_lin', answers: 'msg_u3' },
    tavern: { user: { version: 3, rules: [], officialOverrides: {}, hostedNativeFcEnabled: true, hostedNativeFcScope: 'agent' } },
});

add('native-fc-global-overridden', '全局范围的原生函数调用开关被群会话关掉。', ['hosted native fc override'], {
    group: group({ conversationOverrides: { rules: { 'official:builtin_hosted_native_fc': false } } }),
    history: chat, request: { speaker: 'agent_lin', answers: 'msg_u3' },
    tavern: { user: { version: 3, rules: [], officialOverrides: {}, hostedNativeFcEnabled: true, hostedNativeFcScope: 'global' } },
});

const thoughtful = [
    user(0, '谁带读？'),
    lin(1, `${chain}我来。\n<think>\n其实想让乔来。\n</think>\n就这么定。`),
    qiao(2, `行内的 <think>不算</think> 保留。\n${html}`),
    lin(3, `${html}\n第二条带 HTML 的。`),
    qiao(4, `<p>最近的一条 <em>HTML</em>。</p>`),
    user(5, '好的。'),
];
add('thought-chain-off', '默认剥掉历史里的元思考链与独占行的思考标签，系统提示词与邀请指令同样经过。', ['thought chain strip'], {
    group: group({ groupPrompt: `示例：\n${chain}以上不该出现。` }),
    history: thoughtful, request: { speaker: 'agent_qiao', answers: 'msg_u5' },
});

add('thought-chain-on', '设置里保留元思考链。', ['thought chain keep'], {
    settings: settings({ enableThoughtChainInjection: true }),
    history: thoughtful, request: { speaker: 'agent_qiao', answers: 'msg_u5' },
});

add('sanitizer-on', '上下文净化：较早的助手发言 HTML 转 Markdown（最近两条不动），净化过的消息不再带时间绑定。', ['context sanitizer', 'timestamp dropped'], {
    settings: settings({ enableContextSanitizer: true }),
    history: thoughtful, request: { speaker: 'agent_lin', answers: 'msg_u5' },
});

add('sanitizer-depth-0', '净化深度为 0：全部助手发言都净化；保留元思考链。', ['context sanitizer depth'], {
    settings: settings({ enableContextSanitizer: true, contextSanitizerDepth: 0, enableThoughtChainInjection: true }),
    history: thoughtful, request: { speaker: 'agent_lin', answers: 'msg_u5' },
});

add('canvas-placeholder', '最后一条用户发言里的 Canvas 占位符换成 Canvas 内容；内容里的 $&、$$、$\'、$` 按替换串的规则生效。', ['canvas placeholder', 'replacement patterns'], {
    history: [user(0, '较早的 {{VCPChatCanvas}} 不换。'), lin(1, '好。'), user(2, '看这段：{{VCPChatCanvas}}，再看一遍 {{VCPChatCanvas}}')],
    request: { speaker: 'agent_lin', answers: 'msg_u2' },
    runtime: { canvas: { content: 'const price = "$$5"; // $& 与 $\' 与 $` 与 $1', path: 'D:\\Canvas\\demo.js', errors: '' } },
});

add('canvas-closed', 'Canvas 窗口没开：占位符换成说明文字。', ['canvas closed'], {
    history: [user(0, '看这段：{{VCPChatCanvas}}')],
    request: { speaker: 'agent_lin', answers: 'msg_u0' },
    runtime: { canvas: { error: 'Canvas window is not open.' } },
});

add('workspace-placeholder', '系统提示词里的工作区占位符（成员设定、群设定、规则里各一处）展开成目录树；群会话指定的工作区优先。', ['workspace placeholder'], {
    group: group({ groupPrompt: '资料在 {{VCPChatWorkSpace:Archive}}。', conversationOverrides: { workspaceId: 'ws_books', rules: {} } }),
    agents: { ...AGENTS, agent_lin: { ...AGENTS.agent_lin, systemPrompt: '你是林。\n{{VCPChatWorkSpace}}' } },
    settings: settings({ activeWorkspaceId: 'ws_archive' }),
    history: chat, request: { speaker: 'agent_lin', answers: 'msg_u3' },
    tavern: { user: { version: 3, rules: [rule('u_ws', 'system_suffix', '规则里的：{{VCPChatWorkSpace:Books}}', { wrap: false })], officialOverrides: {} } },
    runtime: { workspaces: [
        { id: 'ws_books', alias: 'Books', path: 'D:\\Books', enabled: true, tree: { text: '书单.md\n目录/\n  A 区.txt', fileCount: 2, truncated: false, depth: 2, requestedDepth: 3, collapsedDirs: 0, omittedLines: 0 } },
        { id: 'ws_archive', alias: 'Archive', path: 'D:\\Archive', enabled: true, tree: { text: '旧档.txt', fileCount: 1, truncated: true, depth: 3, requestedDepth: 3, collapsedDirs: 0, omittedLines: 2 } },
    ] },
});

add('regex-rules-ignored', '成员的正则规则（配置里的与 regex_rules.json）在群聊里不用。', ['regex rules not applied'], {
    agents: { ...AGENTS, agent_lin: { ...AGENTS.agent_lin, stripRegexes: [{ id: 'r0', findPattern: '/图书馆/g', replaceWith: '（不该出现）', applyToContext: true, applyToRoles: ['user', 'assistant'] }] } },
    regexRules: { agent_lin: [{ id: 'r1', findPattern: '/《(.+?)》/g', replaceWith: '（不该出现）', applyToContext: true, applyToRoles: ['user', 'assistant'] }] },
    history: chat, request: { speaker: 'agent_lin', answers: 'msg_u3' },
});

add('jev-tool-injection', 'JEV 群：开启工具注入时走 chatvcp 接口；服务器地址带路径；没有密钥。', ['jev', 'tool injection url', 'no api key'], {
    group: group({ mode: 'jev', modeSettings: { jev: { maxAutonomousRounds: 6 } } }),
    settings: { userName: '', vcpServerUrl: 'https://vcp.example.invalid:8443/v1/chat/completions', enableVcpToolInjection: true },
    history: [{ role: 'user', content: '没有名字的用户。', timestamp: at(0), id: 'msg_u0' }],
    request: { speaker: 'agent_lin', answers: 'msg_u0' },
});

add('odd-model-params', '参数的边角：温度不是数字（写成 null）、输出上限是十六进制字符串与带尾巴的数字、流式写成数组。', ['model params'], {
    agents: {
        agent_lin: { ...AGENTS.agent_lin, temperature: '温热', maxOutputTokens: '0x10', streamOutput: ['true'] },
        agent_qiao: { ...AGENTS.agent_qiao, temperature: '-0', maxOutputTokens: '12abc' },
    },
    history: chat, request: { speaker: 'agent_lin', answers: 'msg_u3' },
});

add('odd-model-params-2', '温度是 -0、输出上限带尾巴。', ['model params'], {
    agents: {
        agent_lin: AGENTS.agent_lin,
        agent_qiao: { ...AGENTS.agent_qiao, temperature: '-0', maxOutputTokens: '12abc', streamOutput: 'TRUE' },
    },
    history: chat, request: { speaker: 'agent_qiao', answers: 'msg_u3' },
});

add('avatar', '成员目录里有头像文件：作者信息带按修改时间编号的头像地址与头像颜色。', ['author avatar'], {
    history: chat, request: { speaker: 'agent_lin', answers: 'msg_u3' },
    avatars: { agent_lin: { file: 'avatar.jpg', mtimeMs: 1789990000499.5 } },
});

add('blank-system-prompt', '成员设定只有空白、没有群设定：不发系统消息。', ['no system message'], {
    agents: { ...AGENTS, agent_lin: { ...AGENTS.agent_lin, systemPrompt: '  \n ' } },
    history: chat, request: { speaker: 'agent_lin', answers: 'msg_u3' },
});

add('speaker-labels', '发言者的名字：消息自带的、按成员标识查到的、已不是成员的写成 AI；正文已经带前缀的不重复加；没有时间戳或标识的不带时间绑定。', ['speaker label', 'no timestamp binding'], {
    history: [
        { role: 'user', content: '[阿澈的发言] 我自己写了前缀。', timestamp: at(0), id: 'msg_u0' },
        { role: 'assistant', agentId: 'agent_qiao', content: '没带名字的成员发言。', timestamp: at(1), id: 'msg_a1' },
        { role: 'assistant', agentId: 'agent_gone', content: '已退群成员的发言。', timestamp: at(2), id: 'msg_a2' },
        { role: 'assistant', name: 7, agentId: 'agent_lin', content: '名字是数字。', timestamp: String(at(3)), id: 'msg_a3' },
        { role: 'assistant', name: '林', agentId: 'agent_lin', content: '没有标识。', timestamp: at(4) },
        { role: 'user', name: '', content: '', id: 'msg_u5', timestamp: at(5) },
    ],
    request: { speaker: 'agent_lin', answers: 'msg_u5' },
});

add('empty-history', '话题还没有发言：只有系统提示词与邀请指令。', ['empty history'], {
    history: [], request: { speaker: 'agent_lin', invited: true },
});

// 发不出去的情形：录下的是错误原因。
add('error-no-model', '成员没有配置模型。', ['error'], {
    agents: { ...AGENTS, agent_lin: { ...AGENTS.agent_lin, model: '  ' } },
    history: chat, request: { speaker: 'agent_lin', answers: 'msg_u3' },
});
add('error-no-unified-model', '启用了群统一模型但没有填。', ['error'], {
    group: group({ useUnifiedModel: true, unifiedModel: '' }),
    history: chat, request: { speaker: 'agent_lin', answers: 'msg_u3' },
});
add('error-no-server', '没有配置服务器地址。', ['error'], {
    settings: { userName: '阿澈' }, history: chat, request: { speaker: 'agent_lin', answers: 'msg_u3' },
});
add('error-bad-server', '服务器地址不是 HTTP(S) 地址。', ['error'], {
    settings: settings({ vcpServerUrl: 'ftp://example.invalid' }), history: chat, request: { speaker: 'agent_lin', answers: 'msg_u3' },
});
add('error-topic-gone', '群配置里已经没有这个话题。', ['error'], {
    group: group({ topics: [{ id: 'another_topic', name: '别的', createdAt: 1 }] }),
    history: chat, request: { speaker: 'agent_lin', answers: 'msg_u3' },
});
add('error-member-gone', '发言成员的配置读不到。', ['error'], {
    history: chat, request: { speaker: 'agent_gone', answers: 'msg_u3' },
});

// ---- 写输入 ----

const writeJson = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2));
};

function writeInputs(name) {
    const spec = fixtures[name];
    const dir = path.join(OUT, name);
    fs.rmSync(dir, { recursive: true, force: true });
    const app = path.join(dir, 'app-data');
    const groupConfig = spec.group || group();
    writeJson(path.join(app, 'settings.json'), spec.settings || settings());
    writeJson(path.join(app, 'AgentGroups', GROUP, 'config.json'), groupConfig);
    for (const [id, config] of Object.entries(spec.agents || AGENTS)) writeJson(path.join(app, 'Agents', id, 'config.json'), config);
    for (const [id, rules] of Object.entries(spec.regexRules || {})) writeJson(path.join(app, 'Agents', id, 'regex_rules.json'), rules);
    for (const [id, avatar] of Object.entries(spec.avatars || {})) {
        const file = path.join(app, 'Agents', id, avatar.file);
        fs.writeFileSync(file, 'synthetic avatar');
        fs.utimesSync(file, avatar.mtimeMs / 1000, avatar.mtimeMs / 1000);
    }
    // 历史单行保存：文件大小进了会话监视占位符，不能随检出时的换行转换变化。
    const history = path.join(app, 'UserData', GROUP, 'topics', TOPIC, 'history.json');
    fs.mkdirSync(path.dirname(history), { recursive: true });
    fs.writeFileSync(history, JSON.stringify(spec.history));
    const mtime = spec.runtime?.historyMtimeMs ?? T0 + 600000;
    fs.utimesSync(history, mtime / 1000, mtime / 1000);
    if (spec.tavern?.user) writeJson(path.join(app, 'VCPChatTarven.json'), spec.tavern.user);
    if (spec.tavern?.official) writeJson(path.join(app, 'VCPChatTarven.official.json'), spec.tavern.official);
    const stat = fs.statSync(history);
    const avatars = Object.fromEntries(Object.entries(spec.avatars || {}).map(([id, avatar]) =>
        [id, { file: avatar.file, mtimeMs: fs.statSync(path.join(app, 'Agents', id, avatar.file)).mtimeMs }]));
    writeJson(path.join(dir, 'fixture.json'), {
        description: spec.description,
        covers: spec.covers,
        request: {
            topic: { ownerType: 'group', ownerId: GROUP, topicId: TOPIC },
            id: REPLY, kind: 'reply', speaker: spec.request.speaker,
            answers: spec.request.answers || null, prompt: spec.request.prompt || null, invited: spec.request.invited === true,
        },
        runtime: {
            userDataRoot: `${VROOT}\\UserData`,
            agentsRoot: `${VROOT}\\Agents`,
            now: spec.runtime?.now ?? NOW,
            // 录制时历史文件的修改时间（Node 的 mtimeMs）与字节数：检出后的文件时间不作数，测试直接用这里的。
            historyStat: { mtimeMs: stat.mtimeMs, size: stat.size },
            ...(Object.keys(avatars).length ? { avatars } : {}),
            ...Object.fromEntries(['canvas', 'liveReferences', 'media', 'workspaces'].filter(key => spec.runtime?.[key] !== undefined).map(key => [key, spec.runtime[key]])),
        },
    });
    return dir;
}

// ---- 录制（单份，在子进程里） ----

async function record(name) {
    const dir = path.join(OUT, name);
    const app = path.join(dir, 'app-data');
    const fixture = JSON.parse(fs.readFileSync(path.join(dir, 'fixture.json'), 'utf8'));
    const { request, runtime } = fixture;

    // “现在”固定。
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
        constructor(...args) { if (args.length) super(...args); else super(runtime.now); }
        static now() { return runtime.now; }
    };

    // 虚拟数据目录下的读取映射到夹具目录：请求体里出现的路径因此与机器无关。
    const fse = require('fs-extra');
    const real = file => (typeof file === 'string' && file.toLowerCase().startsWith(VROOT.toLowerCase()) ? path.join(app, file.slice(VROOT.length)) : file);
    for (const method of ['pathExists', 'readJson', 'stat', 'readFile']) {
        const original = fse[method].bind(fse);
        fse[method] = (file, ...rest) => original(real(file), ...rest);
    }

    const Module = require('node:module');
    const inert = new Proxy(function () {}, { get: (_target, key) => (key === 'then' ? undefined : inert), apply: () => undefined });
    const load = Module._load;
    Module._load = function (id, parent, isMain) {
        if (id === 'electron') return inert;
        if (/[\\/]modelTrajectory$/.test(id)) return { beginTrajectoryCall: () => ({ chunk() {}, finish() {} }), sessionKeyFromContext: () => 's', sourceFromContext: value => value };
        if (id === './topicTitleManager') return { triggerSummarizationIfNeeded: async () => {} };
        return load.call(this, id, parent, isMain);
    };
    const quiet = { log: console.log, warn: console.warn, error: console.error };
    console.log = console.warn = console.error = () => {};

    const ROOT = path.join(__dirname, '..', '..');
    const groupChat = require(path.join(ROOT, 'Groupmodules/groupchat.js'));
    const agentHandlers = require(path.join(ROOT, 'modules/ipc/agentHandlers.js'));
    const conversationContext = require(path.join(ROOT, 'modules/services/conversationContext.js'));
    const tavernHandlers = require(path.join(ROOT, 'modules/ipc/tavernHandlers.js'));
    const workspaceHandlers = require(path.join(ROOT, 'modules/ipc/workspaceHandlers.js'));
    const canvasHandlers = require(path.join(ROOT, 'modules/ipc/canvasHandlers.js'));
    const fileManager = require(path.join(ROOT, 'modules/fileManager.js'));
    const contextSanitizer = require(path.join(ROOT, 'modules/contextSanitizer.js'));
    const { normalizePromptSettings, expandWorkspacePlaceholders } = require(path.join(ROOT, 'modules/services/workspacePromptPlaceholders.js'));
    const { buildGroupSpeakerRequest } = require(path.join(ROOT, 'Groupmodules/groupRequest.js'));
    Module._load = load;

    const settingsFile = `${VROOT}\\settings.json`;
    const appSettings = JSON.parse(fs.readFileSync(path.join(app, 'settings.json'), 'utf8'));
    groupChat.initializePaths({ APP_DATA_ROOT_IN_PROJECT: app, USER_DATA_DIR: runtime.userDataRoot, AGENT_DIR: runtime.agentsRoot, SETTINGS_FILE: settingsFile });
    groupChat.initializeRuntimeServices({});
    agentHandlers.initialize({ AGENT_DIR: runtime.agentsRoot, USER_DATA_DIR: runtime.userDataRoot, SETTINGS_FILE: settingsFile, USER_AVATAR_FILE: `${VROOT}\\UserData\\user_avatar.png`, settingsManager: inert });

    // 规则仓库会补建、迁移文件：放到临时目录里读，夹具不被改动。
    const tavernDir = fs.mkdtempSync(path.join(os.tmpdir(), 'group-fixture-tavern-'));
    for (const file of ['VCPChatTarven.json', 'VCPChatTarven.official.json']) {
        if (fs.existsSync(path.join(app, file))) fs.copyFileSync(path.join(app, file), path.join(tavernDir, file));
    }
    tavernHandlers.initialize({ APP_DATA_ROOT_IN_PROJECT: tavernDir });

    // 工作区索引是运行态：目录树来自夹具，占位符的解析与排版是真实代码（workspaceHandlers.expandPlaceholders 的原样写法）。
    const { createWorkspaceIndex } = await import('./workspace-index.mjs');
    const index = createWorkspaceIndex(runtime.workspaces || []);
    const active = () => (index.list().some(ws => ws.id === appSettings.activeWorkspaceId && ws.enabled) ? appSettings.activeWorkspaceId : null);
    const promptSettings = normalizePromptSettings(appSettings.workspacePromptSettings);
    const recorded = { workspace: [], sanitized: [] };
    workspaceHandlers.expandPlaceholders = async (text, snapshot) => {
        const expanded = await expandWorkspacePlaceholders(text, {
            index, activeWorkspaceId: snapshot ? snapshot.activeWorkspaceId : active(), settings: snapshot?.promptSettings || promptSettings,
        });
        recorded.workspace.push({ text, expanded });
        return expanded;
    };
    conversationContext.initialize({
        load: owner => groupChat.getAgentGroupConfig(owner.id),
        workspace: () => ({ workspaces: index.list(), activeWorkspaceId: active(), promptSettings: { ...promptSettings } }),
        rules: () => tavernHandlers.readStore(),
    });

    // 主进程的运行态替身：Canvas、实时引用的读取、媒体文件的字节。
    canvasHandlers.handleGetLatestCanvasContent = async () => runtime.canvas || { error: 'Canvas window is not open.' };
    fileManager.readLiveReferenceSnapshot = async data => {
        const key = data.sourcePath || data.internalPath || data.src || '';
        return runtime.liveReferences?.[key] || { status: 'missing', text: null, resolvedPath: null };
    };
    fileManager.getFileAsBase64 = async source => {
        const frame = typeof source === 'string' && source.startsWith('file://') ? runtime.media?.[source] : null;
        return frame ? { success: true, base64Frames: [frame] } : { success: false, error: '文件未找到', base64Frames: [] };
    };
    const sanitizeContent = contextSanitizer.sanitizeContent.bind(contextSanitizer);
    contextSanitizer.sanitizeContent = (text, keepThoughtChains = false) => {
        const markdown = sanitizeContent(text, keepThoughtChains);
        if (markdown !== text) recorded.sanitized.push({ text, keepThoughtChains, markdown });
        return markdown;
    };

    let built = null, failure = null;
    try {
        built = await buildGroupSpeakerRequest({
            groupId: request.topic.ownerId, topicId: request.topic.topicId, agentId: request.speaker, replyId: request.id,
            ...(request.answers ? { answers: request.answers } : {}),
            ...(typeof request.prompt === 'string' && request.prompt.trim() ? { invitePrompt: request.prompt } : {}),
        }, { groupChat, loadAgent: agentHandlers.getAgentConfigById, settingsFile });
    } catch (error) {
        failure = error;
    }
    Object.assign(console, quiet);
    fs.rmSync(tavernDir, { recursive: true, force: true });

    writeJson(path.join(dir, 'recorded.materials.json'), recorded);
    if (failure) {
        writeJson(path.join(dir, 'expected.error.json'), { message: String(failure?.message || failure) });
        return;
    }
    // 主进程把答复整个 JSON.stringify 后交给核心，核心原样转发其中的 body：这就是发给后端的全部字节。
    fs.writeFileSync(path.join(dir, 'expected.body.json'), JSON.stringify(built.body));
    writeJson(path.join(dir, 'expected.meta.json'), JSON.parse(JSON.stringify({ transport: built.transport, name: built.name, author: built.author })));
}

if (process.argv[2] === '--one') {
    record(process.argv[3]).then(() => process.exit(0), error => { console.error(error); process.exit(1); });
} else {
    if (process.platform !== 'win32') throw new Error('夹具里的路径是 Windows 写法，请在 Windows 上录制');
    const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(fixtures);
    for (const name of names) {
        if (!fixtures[name]) throw new Error(`没有这份夹具：${name}`);
        writeInputs(name);
        const result = spawnSync(process.execPath, [__filename, '--one', name], { stdio: 'inherit' });
        if (result.status !== 0) throw new Error(`${name} 录制失败`);
        console.log(`已录制 ${name}`);
    }
}
