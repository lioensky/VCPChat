// 生成 fixtures/ 下的全部合成夹具（输入部分）。内容都是编的，不含任何真实数据。
// 用法：node tests/core-request/make-fixtures.mjs
// 期望文件（expected.*、recorded.*）是用旧 JS 组装链路录下的；那条链路已随请求体移入核心而删除，
// 现在由 Rust 的 request_bodies_match_the_recorded_fixtures_byte_for_byte 对着它们验收。
// 改了输入或加了夹具：能在旧链路上表达的用 record-base.mjs 在旧检出上重录，其余对着核心的输出人工核定。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = fileURLToPath(new URL('./fixtures/', import.meta.url));
const AGENT = 'agent_lin';
const TOPIC = 'topic_1790000000000';
const ROOT = 'H:\\VCPChat\\AppData\\UserData';
const T0 = 1790000100000; // 夹具里的第一条消息时间
const at = n => T0 + n * 60000;

const user = (n, content, extra = {}) => ({ role: 'user', name: '阿澈', content, timestamp: at(n), id: `msg_u${n}`, ...extra });
const assistant = (n, content, extra = {}) => ({
    role: 'assistant', name: '林', agentId: AGENT, avatarUrl: null, avatarColor: '#5a7d9a',
    content, timestamp: at(n), id: `msg_a${n}`, isGroupMessage: false, finishReason: 'completed', ...extra,
});
const baseConfig = (extra = {}) => ({
    name: '林',
    systemPrompt: '你是{{AgentName}}，一位说话简短的图书管理员。',
    model: 'demo-model-1',
    temperature: 0.7,
    contextTokenLimit: 128000,
    maxOutputTokens: 4096,
    streamOutput: true,
    topics: [{ id: TOPIC, name: '借书', createdAt: 1790000000000 }],
    ...extra,
});
const baseSettings = (extra = {}) => ({
    userName: '阿澈',
    vcpServerUrl: 'http://127.0.0.1:6005',
    vcpApiKey: 'fixture-key',
    ...extra,
});
const request = (extra = {}) => ({
    topic: { ownerType: 'agent', ownerId: AGENT, topicId: TOPIC },
    id: 'reply_0123456789abcdef0123456789abcdef',
    answers: null, automatic: false, continuation: false, compress: false, prompt: null,
    ...extra,
});
const chat = [
    user(0, '《海边的图书馆》还在架上吗？'),
    assistant(1, '在的，三楼东侧 B 区第 4 排。'),
    user(2, '能帮我留到周五吗？'),
];

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const attachmentPath = name => `file://${ROOT}\\attachments\\${name}`;
function stored(name, type, hash, ext, data = {}) {
    const internalFileName = `${hash}.${ext}`;
    const internalPath = attachmentPath(internalFileName);
    return {
        type, src: internalPath, name, size: 2048,
        _fileManagerData: { id: `att_${hash.slice(0, 8)}`, name, internalFileName, internalPath, type, size: 2048, hash, createdAt: at(0), ...data },
    };
}
// 一张 1x1 的 JPEG 的开头几个字节：真实链路里这是 sharp 缩放并重编码后的结果。
const FRAME_1 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=';
const FRAME_2 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8h/9k=';

const toolResult = (hidden, body) => `[[VCP调用结果信息汇总:${hidden ? ' [HIDDEN]' : ''}\n- 工具名称: BookSearch\n- 执行状态: ✅ SUCCESS\n- 返回内容: ${body}\nVCP调用结果结束]]`;
const batch = (id, text) => `<<<[VCP_TOOL_BATCH_START:${id}]>>>\n${text}\n<<<[VCP_TOOL_BATCH_END:${id}]>>>`;
const receipt = (id, text) => `\n<<<[ROLE_DIVIDE_USER]>>>\n${batch(id, text)}\n<<<[END_ROLE_DIVIDE_USER]>>>\n`;
const thoughtChain = '[--- VCP元思考链: "借阅判断" ---]\n先确认馆藏，再看预约规则。\n[--- 元思考链结束 ---]\n';
const htmlReply = '<div class="card" style="padding:8px"><h3>预约结果</h3><p>已为你保留 <strong>《海边的图书馆》</strong>。</p><ul><li>取书地点：三楼</li><li>期限：<em>周五</em></li></ul><img src="https://example.invalid/stamp.png" alt="印章"></div>';

const fixtures = {};
function add(name, description, covers, parts) {
    fixtures[name] = { description, covers, ...parts };
}

add('plain-text', '最普通的一问一答：系统提示词、话题前缀、模型参数、时间戳绑定。', ['plain text', 'timestamps on', 'model params'], {
    config: baseConfig({ top_p: '0.9', top_k: '40' }),
    history: chat,
    request: request({ answers: 'msg_u2' }),
});

add('no-timestamps', '消息没有 id 或时间戳、没有系统提示词、可选模型参数留空、非流式配置。', ['timestamps off', 'unset model params', 'no system prompt', 'thinking placeholder'], {
    config: baseConfig({ systemPrompt: '', temperature: '', contextTokenLimit: null, maxOutputTokens: '', streamOutput: 'false', model: '' }),
    history: [
        { role: 'user', content: '有人在吗？' },
        { role: 'assistant', content: '在。', timestamp: '1790000160000', id: 'msg_text_time' },
        { role: 'user', content: '闭馆时间是几点？', id: 'msg_no_time' },
        { role: 'assistant', content: '思考中', isThinking: true, id: 'msg_thinking', timestamp: at(9) },
    ],
    request: request({ answers: 'msg_no_time' }),
});

add('image-attachment', '图片附件内联为多模态帧；隐藏的附件、扫描版 PDF 的内嵌页图、音频附件、读不到的图片。', ['multimodal image attachment', 'hidden attachment', 'pdf image frames', 'audio attachment'], {
    config: baseConfig(),
    history: [
        user(0, '这是书的封面。', { attachments: [
            stored('封面.png', 'image/png', HASH_A, 'png'),
            { ...stored('草稿.png', 'image/png', 'c'.repeat(64), 'png'), hiddenInContext: true },
        ] }),
        assistant(1, '看到了，是蓝色封面的那一版。'),
        user(2, '', { attachments: [
            stored('借阅单.pdf', 'application/pdf', HASH_B, 'pdf', { imageFrames: [FRAME_1, FRAME_2], pdfMeta: { totalPages: 5 }, extractedText: '（第 1–2 页为扫描图像）' }),
            stored('留言.mp3', 'audio/mpeg', 'd'.repeat(64), 'mp3'),
            stored('丢失.jpg', 'image/jpeg', 'e'.repeat(64), 'jpg'),
        ] }),
    ],
    request: request({ answers: 'msg_u2' }),
    runtime: { attachmentFrames: {
        [`${HASH_A}.png`]: { success: true, base64Frames: [FRAME_1], isGif: false },
        [`${'d'.repeat(64)}.mp3`]: { success: true, base64Frames: ['SUQzBAAAAAAAI1RTU0UAAAAPAAADTGF2ZjU4'], isGif: false },
    } },
});

add('document-attachment', '文档附件的正文、实时引用的各种状态、无法内联的文件、只有附件没有正文的消息。', ['document attachment', 'live reference', 'attachment-only message'], {
    config: baseConfig(),
    history: [
        user(0, '请按这份规则办理。', { attachments: [
            stored('借阅规则.txt', 'text/plain', HASH_A, 'txt', { extractedText: '第一条 每人每次限借三册。\n第二条 逾期每日罚款一角。' }),
            stored('馆藏.zip', 'application/zip', HASH_B, 'zip'),
        ] }),
        assistant(1, '好的，按规则来。'),
        user(2, '', { attachments: [
            { type: 'text/markdown', name: '书单.md', src: 'D:\\Books\\书单.md', isLiveReference: true,
                _fileManagerData: { name: '书单.md', type: 'text/markdown', isLiveReference: true, liveSource: 'workspace', sourcePath: 'D:\\Books\\书单.md',
                    workspaceRef: { alias: 'Books', relPath: '书单.md' }, extractedText: '（附加时的旧内容）' } },
            { type: 'text/plain', name: '便签.txt', src: 'D:\\Notes\\便签.txt', isLiveReference: true,
                _fileManagerData: { name: '便签.txt', type: 'text/plain', isLiveReference: true, liveSource: 'external', sourcePath: 'D:\\Notes\\便签.txt', extractedText: '周五前还书' } },
            { type: 'application/octet-stream', name: '索引.db', src: 'D:\\Books\\索引.db', isLiveReference: true,
                _fileManagerData: { name: '索引.db', isLiveReference: true, liveSource: 'workspace', workspaceRef: { alias: 'Books', relPath: '索引.db' }, binarySkipped: true } },
            { type: 'text/plain', name: '全集.txt', src: 'D:\\Books\\全集.txt', isLiveReference: true,
                _fileManagerData: { name: '全集.txt', isLiveReference: true, oversizePathOnly: true } },
        ] }),
        assistant(3, '书单收到了。'),
        user(4, '', { attachments: [{ ...stored('废稿.txt', 'text/plain', 'f'.repeat(64), 'txt', { extractedText: '不要看' }), hiddenInContext: true }] }),
    ],
    request: request({ answers: 'msg_u4' }),
    runtime: { liveReferences: {
        'D:\\Books\\书单.md': { status: 'live', text: '# 书单\n- 海边的图书馆\n- 雾中灯塔', resolvedPath: 'D:\\Books\\书单.md' },
        'D:\\Notes\\便签.txt': { status: 'missing', text: null, resolvedPath: 'D:\\Notes\\便签.txt' },
    } },
});

add('regex-rules', 'Agent 的正则规则：按角色、深度、作用域筛选，当前这条用户消息不处理。', ['regex rules'], {
    config: baseConfig({ stripRegexes: [{ id: 'ignored', findPattern: '/海边/g', replaceWith: '（配置内的规则被 regex_rules.json 取代）', applyToContext: true, applyToRoles: ['user', 'assistant'] }] }),
    regexRules: [
        { id: 'r1', title: '去掉舞台说明', findPattern: '/（[^）]*）/g', replaceWith: '', applyToContext: true, applyToFrontend: true, applyToRoles: ['assistant'], minDepth: 1, maxDepth: -1 },
        { id: 'r2', title: '书名加注', findPattern: '/《(.+?)》/g', replaceWith: '《$1》[馆藏:$&]', applyToContext: true, applyToRoles: ['user'], minDepth: 1, maxDepth: 2 },
        { id: 'r3', title: '只在界面生效', findPattern: '/三楼/g', replaceWith: '3F', applyToFrontend: true, applyToRoles: ['user', 'assistant'] },
        { id: 'r4', title: '已停用', findPattern: '/周五/g', replaceWith: '星期五', enabled: false, applyToContext: true, applyToRoles: ['user', 'assistant'] },
        { id: 'r5', title: '忽略大小写与后行断言', findPattern: '/(?<=b)\\s*区/gi', replaceWith: '-ZONE', applyToContext: true, applyToRoles: ['assistant'], minDepth: 1, maxDepth: 1 },
        { id: 'r6', title: '非法的写法', findPattern: '没有斜杠', replaceWith: 'x', applyToContext: true, applyToRoles: ['user', 'assistant'] },
        { id: 'r7', title: '删除（没有替换内容）', findPattern: '/吗/', applyToContext: true, applyToRoles: ['user'], minDepth: 2 },
    ],
    history: [
        user(0, '《海边的图书馆》还在架上吗？'),
        assistant(1, '（翻了翻目录）在的，三楼东侧 B 区。'),
        user(2, '《雾中灯塔》呢？周五能取吗？'),
        assistant(3, '（点头）也在 b  区，周五可以。'),
        user(4, '那把《海边的图书馆》也留给我吗？'),
    ],
    request: request({ answers: 'msg_u4' }),
});

add('tavern-preset', '高级回复规则：系统后缀、用户后缀、按深度注入；包裹与否、作用域、官方规则的覆盖、会话级开关。', ['tavern preset', 'conversation overrides'], {
    config: baseConfig({ conversationOverrides: { rules: { 'user:u_group': true, 'user:u_ctx_user': false, 'official:o_tone': true } } }),
    tavern: {
        version: 3,
        rules: [
            { id: 'u_sys', name: '系统后缀', type: 'system_suffix', content: '回答时不要使用表情符号。', enabled: true, scope: 'global', wrap: true, order: 3 },
            { id: 'u_sys_plain', name: '不包裹的系统后缀', type: 'system_suffix', content: '馆内禁止饮食。', enabled: true, scope: 'agent', wrap: false, order: 1 },
            { id: 'u_group', name: '只对群聊', type: 'system_suffix', content: '（群聊规则，单聊里即使被会话打开也不生效）', enabled: false, scope: 'group', wrap: false },
            { id: 'u_user', name: '用户后缀', type: 'user_suffix', content: '请用一句话回答。', enabled: true, scope: 'agent', wrap: true },
            { id: 'u_ctx_deep', name: '深处注入', type: 'context_inject', content: '提醒：读者证号 L-2041。', enabled: true, scope: 'global', wrap: false, role: 'assistant', depth: 2 },
            { id: 'u_ctx_tail', name: '末尾注入', type: 'context_inject', content: '今天是闭馆整理日。', enabled: true, scope: 'agent', wrap: true, role: 'user', depth: 0 },
            { id: 'u_ctx_user', name: '被会话关掉', type: 'context_inject', content: '（会话里关掉了）', enabled: true, scope: 'global', wrap: false, role: 'user', depth: 1 },
            { id: 'u_off', name: '已停用', type: 'user_suffix', content: '（停用）', enabled: false, scope: 'global' },
            { id: 'u_blank', name: '空内容', type: 'system_suffix', content: '   ', enabled: true, scope: 'global' },
        ],
        officialOverrides: { o_brief: { enabled: true, order: 0 } },
    },
    tavernOfficial: {
        version: 3,
        rules: [
            { id: 'o_brief', builtinKey: 'o_brief', name: '官方：简洁', type: 'system_suffix', content: '【官方】保持简洁。', enabled: false, scope: 'global', wrap: false, source: 'official', isBuiltin: true },
            { id: 'o_tone', builtinKey: 'o_tone', name: '官方：语气', type: 'user_suffix', content: '【官方】语气平和。', enabled: false, scope: 'agent', wrap: false, source: 'official', isBuiltin: true },
        ],
    },
    history: chat,
    request: request({ answers: 'msg_u2' }),
});

const sanitizerHistory = [
    user(0, '帮我预约<b>这本</b>书。'),
    assistant(1, htmlReply),
    user(2, '再查一下 <think> 标签是什么意思。'),
    assistant(3, `字面量 <think> 与 </think> 只是标签说明。\n<p>它们<code>不会</code>被删掉。</p>\n\n\n\n<table><tr><th>项</th><th>值</th></tr><tr><td>楼层</td><td>3</td></tr></table>`),
    user(4, '查一下库存。'),
    assistant(5, `<p>正在查询</p>\n<<<[TOOL_REQUEST]>>>\ntool_name:「始」BookSearch「末」,\nquery:「始」<b>海边</b>「末」\n<<<[END_TOOL_REQUEST]>>>`),
    user(6, '结果呢？'),
    assistant(7, '<p>库存 <strong>2</strong> 册。</p>'),
    user(8, '好的。'),
    assistant(9, '<p>最近两条助手消息不处理。</p>'),
    user(10, '谢谢。'),
];
add('sanitizer-on', '上下文净化开启、深度 1：较早的助手消息由 HTML 转成 Markdown，最近 1 条保持原样；含原始工具块的消息直通。', ['sanitizer on with depth', 'html to markdown'], {
    config: baseConfig(),
    settings: baseSettings({ enableContextSanitizer: true, contextSanitizerDepth: 1 }),
    history: sanitizerHistory,
    request: request({ answers: 'msg_u10' }),
});
add('sanitizer-default-depth', '上下文净化开启但没有写深度（默认 2），同时保留思维链；多模态数组里的文本同样被净化。', ['sanitizer default depth', 'sanitizer keeps thought chains'], {
    config: baseConfig(),
    settings: baseSettings({ enableContextSanitizer: true, enableThoughtChainInjection: true }),
    history: [
        user(0, '有新书吗？'),
        assistant(1, `${thoughtChain}<p>有三本 <em>新书</em>。</p>`, { attachments: [stored('新书.png', 'image/png', HASH_A, 'png')] }),
        user(2, '第一本是什么？'),
        assistant(3, '<h2>雾中灯塔</h2><blockquote>一位守塔人的故事。</blockquote><pre><code class="language-js">const page = 1;\n</code></pre>'),
        user(4, '第二本呢？'),
        assistant(5, '<p>《潮汐笔记》。</p>'),
        user(6, '第三本？'),
        assistant(7, '<p>《盐与纸》。</p>'),
        user(8, '好。'),
    ],
    request: request({ answers: 'msg_u8' }),
    runtime: { attachmentFrames: { [`${HASH_A}.png`]: { success: true, base64Frames: [FRAME_1], isGif: false } } },
});
add('sanitizer-off', '上下文净化关闭：同一份带 HTML 的历史原样发出。', ['sanitizer off'], {
    config: baseConfig(),
    settings: baseSettings({ enableContextSanitizer: false, contextSanitizerDepth: 0 }),
    history: sanitizerHistory,
    request: request({ answers: 'msg_u10' }),
});

const thoughtHistory = [
    user(0, '这本书适合小学生吗？'),
    assistant(1, `${thoughtChain}适合，文字很浅。\n\n<think>\n要不要推荐别的？\n</think>\n另外可以看看绘本区。`),
    user(2, '查一下绘本区的库存。\n<thinking>\n用户自己写的独占行标签同样会被当作思维链。\n</thinking>\n谢谢'),
    assistant(3, `行内的 <think>不算</think> 思维链。\n\n${toolResult(false, '绘本区现有 12 册')}\n\n\n\n${toolResult(true, '这一块被用户隐藏了，不进上下文')}\n\n\n\n查到了，共 12 册。\n  [--- VCP元思考链 ---]  \r\n带回车的也算。\r\n[--- 元思考链结束 ---]`),
    user(4, '好。'),
];
add('thought-chain-off', '默认不带思维链：独占行的思维链块与 think 块被剥掉；隐藏的工具结果块被剥掉并收拢空行。', ['thought chain off', 'hidden tool results'], {
    config: baseConfig(),
    history: thoughtHistory,
    request: request({ answers: 'msg_u4' }),
});
add('thought-chain-on', '设置里打开了思维链注入：思维链保留，隐藏的工具结果块仍然剥掉。', ['thought chain on'], {
    config: baseConfig(),
    settings: baseSettings({ enableThoughtChainInjection: true }),
    history: thoughtHistory,
    request: request({ answers: 'msg_u4' }),
});

const checkpoint = (n, text, extra = {}) => user(n, text, {
    id: `msg_cp${n}`,
    contextCompaction: { kind: 'vchat-context-checkpoint', version: 1, checkpoint: text, diaries: [], ...extra },
});
const checkpointHistory = () => [
        user(0, '很早以前的对话，不会再发出去。'),
        assistant(1, '很早以前的回答。'),
        checkpoint(2, '【更早的快照】读者想借《海边的图书馆》。'),
        user(3, '夹在两份快照之间的消息。'),
        assistant(4, '夹在两份快照之间的回答。'),
        checkpoint(5, `【对话快照】\n<p>读者已预约《海边的图书馆》，周五取书。</p>\n${thoughtChain}\n${toolResult(true, '快照里的隐藏块也原样保留')}`),
        assistant(6, '<p>快照之后的第一条回答。</p>'),
        checkpoint(7, '[UPSTREAM_ERROR] 压缩模型失败时留下的坏快照'),
        user(8, '快照之后的新问题：还能续借吗？'),
];
const checkpointConfig = () => baseConfig({ stripRegexes: [{ id: 'r1', findPattern: '/快照/g', replaceWith: '〔改写〕', applyToContext: true, applyToRoles: ['user', 'assistant'] }] });
add('checkpoint', '历史里有压缩快照：只发最新可用快照之后的内容；快照原文不经过正则、思维链与隐藏块处理；损坏的快照被跳过。', ['checkpoint message', 'compaction summary', 'budget meta'], {
    config: checkpointConfig(),
    settings: baseSettings({ enableContextCompaction: true }),
    history: checkpointHistory(),
    request: request({ answers: 'msg_u8' }),
});
add('checkpoint-sanitized', '同一份带快照的历史，开着上下文净化（深度 0）：快照同样不被净化。', ['checkpoint exempt from sanitizer', 'sanitizer depth 0'], {
    config: checkpointConfig(),
    settings: baseSettings({ enableContextSanitizer: true, contextSanitizerDepth: 0 }),
    history: checkpointHistory(),
    request: request({ answers: 'msg_u8' }),
});

add('temporary-prompt', '用户消息之外另带一段临时提示（例如别处要求的回应）：追加为最后一条用户消息，用户后缀规则落在它上面。', ['temporary prompt'], {
    config: baseConfig(),
    tavern: { version: 3, rules: [{ id: 'u_user', name: '用户后缀', type: 'user_suffix', content: '请用一句话回答。', enabled: true, scope: 'agent', wrap: false }], officialOverrides: {} },
    history: chat,
    request: request({ answers: 'msg_u2', prompt: '[系统提示:] 读者刚刚补充：周五下午三点后才能来。' }),
});
add('automatic-invite', '没有用户参与的自动回复（伙伴留言）：没有指定提示时使用默认邀请语；派工留言的标记随时间绑定带给后端。', ['invite', 'automatic reply', 'plugin intent binding'], {
    config: baseConfig(),
    history: [...chat, assistant(3, '[砚的发言]: 我这边可以代取。', { name: '砚', id: 'msg_partner', _metadata: { isPluginIntent: true, speaker_name: '砚' } })],
    request: request({ answers: 'msg_partner', automatic: true }),
});
add('automatic-invite-custom', '自动回复带有指定的邀请语。', ['invite with custom prompt'], {
    config: baseConfig(),
    history: [...chat, assistant(3, '[砚的发言]: 我这边可以代取。', { name: '砚', id: 'msg_partner' })],
    request: request({ answers: 'msg_partner', automatic: true, prompt: '[系统提示:] 砚在等你的答复，请直接回应。' }),
});
add('continuation', '接着做原来的任务：追加固定的续写提示，不把任何消息当作“当前用户消息”。', ['continuation prompt'], {
    config: baseConfig({ stripRegexes: [{ id: 'r1', findPattern: '/周五/g', replaceWith: '星期五', applyToContext: true, applyToRoles: ['user', 'assistant'] }] }),
    history: [...chat, assistant(3, '可以，我先去登记，')],
    request: request({ answers: 'msg_u2', continuation: true, prompt: '这段提示在续写时不使用' }),
});

const fcCall = (id, args) => ({ id, type: 'function', function: { name: 'vcptools', arguments: JSON.stringify(args) } });
const fcSegments = [
    { content: '我先查一下馆藏。' },
    { tool_calls: [fcCall('call_1', { tool_name: 'BookSearch', query: '海边的图书馆' }), fcCall('call_2', { tool_name: 'BookSearch', query: '雾中灯塔' })] },
    { content: receipt('fc_1', `${toolResult(false, '海边的图书馆：在架 2 册')}\n\n${toolResult(false, '雾中灯塔：在架 1 册')}`), receipt: true },
    { content: '两本都在。再帮你看一下预约队列。' },
    { tool_calls: [fcCall('call_3', { tool_name: 'Reserve', book: '海边的图书馆' })] },
    { content: receipt('fc_2', toolResult(false, '预约成功，保留至周五')), receipt: true },
    { content: '已经预约好了。' },
];
add('native-fc', '托管的原生函数调用开启：请求体带 vcptools 工具；历史里分段保存的调用与回执展开成多轮。同时走带工具注入的接口。', ['native FC on', 'hosted tool history', 'tool injection route'], {
    config: baseConfig(),
    settings: baseSettings({ enableVcpToolInjection: true }),
    tavern: { version: 3, rules: [], officialOverrides: {}, hostedNativeFcEnabled: true, hostedNativeFcScope: 'agent', hostedNativeFcDescription: '  需要查询馆藏或预约时调用。一次调用一个工具。  ' },
    history: [
        user(0, '两本书都帮我查一下，在的话预约第一本。'),
        assistant(1, fcSegments.map(segment => segment.content ?? '').join(''), { assistantSegments: fcSegments }),
        user(2, '谢谢，周五去取。'),
    ],
    request: request({ answers: 'msg_u2' }),
});
add('native-fc-default', '原生函数调用对全部会话开启且没有写说明：使用默认说明。', ['native FC default description'], {
    config: baseConfig(),
    tavern: { version: 3, rules: [], officialOverrides: {}, hostedNativeFcEnabled: true, hostedNativeFcScope: 'global' },
    history: chat,
    request: request({ answers: 'msg_u2' }),
});
add('native-fc-off-here', '原生函数调用只对群聊开启，或被本会话关掉：单聊请求不带工具。', ['native FC scoped out'], {
    config: baseConfig(),
    tavern: { version: 3, rules: [], officialOverrides: {}, hostedNativeFcEnabled: true, hostedNativeFcScope: 'group' },
    history: chat,
    request: request({ answers: 'msg_u2' }),
});

add('music', '音乐播放器开着并允许 Agent 点歌：播放列表插在系统提示词前面，当前曲目与点歌台插在后面。', ['music injection on'], {
    config: baseConfig(),
    settings: baseSettings({ agentMusicControl: true }),
    songlist: [
        { title: '潮汐.flac', artist: '北岸乐队', album: '盐' },
        { title: '  雾中   灯塔.mp3 ', artist: '北岸乐队' },
        { title: '潮汐', artist: '重复的歌名' },
        { title: '无题 v1.5', artist: '佚名' },
        { artist: '没有歌名' },
    ],
    history: chat,
    request: request({ answers: 'msg_u2' }),
    runtime: { music: { currentSongInfo: { title: '潮汐', artist: '北岸乐队', album: '' } } },
});
add('music-info-only', '只有当前曲目信息（没有开点歌），且 Agent 没有系统提示词：新建一条系统消息。', ['music info without system prompt'], {
    config: baseConfig({ systemPrompt: '' }),
    history: chat,
    request: request({ answers: 'msg_u2' }),
    runtime: { music: { currentSongInfo: { title: '雾中灯塔', artist: '北岸乐队', album: '盐' } } },
});
add('music-info-off', '音乐在放，但设置里关掉了曲目信息，也没有开点歌：请求不受影响。', ['music injection off'], {
    config: baseConfig(),
    settings: baseSettings({ musicInfoInjectionEnabled: false }),
    history: chat,
    request: request({ answers: 'msg_u2' }),
    runtime: { music: { currentSongInfo: { title: '雾中灯塔', artist: '北岸乐队', album: '盐' } } },
});

add('project-home', '话题有主工作的首页（ProjectForge）：随请求放进扩展字段。', ['project home'], {
    config: baseConfig(),
    history: chat,
    request: request({ answers: 'msg_u2' }),
    runtime: { projectHome: { [TOPIC]: { projectId: 'proj_reading_room', name: '阅览室改造', content: '# 阅览室改造\n\n目标：周五前完成东侧书架调整。\n', todos: [{ id: 'todo_1', text: '清点 B 区', done: false }] } } },
});
add('project-home-with-fc', '首页与原生函数调用同时存在：两者都写进同一个扩展字段。', ['project home with native FC'], {
    config: baseConfig(),
    tavern: { version: 3, rules: [], officialOverrides: {}, hostedNativeFcEnabled: true, hostedNativeFcScope: 'agent' },
    history: [{ role: 'user', content: '没有时间戳的消息，扩展字段里不会有时间绑定。' }],
    request: request(),
    runtime: { projectHome: { [TOPIC]: { projectId: 'proj_reading_room', name: '', content: '只读首页文件时没有名字和待办。', todos: [] } } },
});

const pet = extra => ({ ready: true, backendKind: 'live2d', outfit: 'default', capabilitiesOutfit: 'default', capabilities: { items: [
    { kind: 'expression', name: 'exp_smile.exp3.json', controlName: '微笑' },
    { kind: 'motion', name: 'wave.motion3.json', controlName: '挥手' },
] }, ...extra });
add('desk-pet', '这个 Agent 的桌宠开着：主进程的挂钩在系统提示词后面追加情绪标记、动作与模型能力说明。', ['hook-added system prompt (desk pet)'], {
    config: baseConfig(),
    history: chat,
    request: request({ answers: 'msg_u2' }),
    runtime: { deskPet: { [AGENT]: pet() } },
});
add('desk-pet-partial', '系统提示词里已经写了情绪标记，桌宠模型还没就绪：只追加动作说明。没有系统提示词的变体见 desk-pet-no-system。', ['hook skips what the prompt already has'], {
    config: baseConfig({ systemPrompt: '你是{{AgentName}}。回复开头写 <!--emo:calm 0.5--> 这样的情绪标记。' }),
    history: chat,
    request: request({ answers: 'msg_u2' }),
    runtime: { deskPet: { [AGENT]: pet({ ready: false }) } },
});
add('desk-pet-no-system', '没有系统提示词时，挂钩自己新建一条系统消息；音乐信息再接在它后面。', ['hook creates the system message', 'hook then music order'], {
    config: baseConfig({ systemPrompt: '' }),
    history: chat,
    request: request({ answers: 'msg_u2' }),
    runtime: { deskPet: { [AGENT]: pet({ backendKind: 'sprite' }) }, music: { currentSongInfo: { title: '潮汐', artist: '北岸乐队' } } },
});

add('workspace-placeholder', '系统提示词与规则里的工作区占位符展开成目录树；会话指定的工作区优先于全局当前工作区。', ['workspace placeholder'], {
    config: baseConfig({
        systemPrompt: '你是{{AgentName}}。\n{{VCPChatWorkSpace}}\n另一个：{{VCPChatWorkSpace: Archive }}\n不存在的：{{VCPChatWorkSpace:Nowhere}}',
        conversationOverrides: { workspaceId: 'ws_books' },
    }),
    settings: baseSettings({ activeWorkspaceId: 'ws_archive', workspacePromptSettings: { enabled: true, maxChars: 5000, maxDepth: 3 } }),
    tavern: { version: 3, rules: [{ id: 'u_sys', name: '规则里的占位符', type: 'system_suffix', content: '再列一次：{{VCPChatWorkSpace}}', enabled: true, scope: 'agent', wrap: false }], officialOverrides: {} },
    history: chat,
    request: request({ answers: 'msg_u2' }),
    runtime: { workspaces: [
        { id: 'ws_books', alias: 'Books', path: 'D:\\Books', enabled: true, tree: { text: '书单.md\n目录/\n  A 区.txt\n  B 区.txt\n旧档/ (未展开)', fileCount: 3, truncated: false, depth: 2, requestedDepth: 3, collapsedDirs: 1, omittedLines: 0 } },
        { id: 'ws_archive', alias: 'Archive', path: 'D:\\Archive', enabled: true, tree: { text: '{{VCPChatWorkSpace:Books}}.txt', fileCount: 1, truncated: true, depth: 3, requestedDepth: 3, collapsedDirs: 0, omittedLines: 2 } },
    ] },
});

add('canvas-placeholder', '当前用户消息里的 Canvas 占位符换成 Canvas 窗口的内容；更早消息里的占位符不动。', ['canvas placeholder'], {
    config: baseConfig(),
    history: [
        user(0, '先看看这段 {{VCPChatCanvas}}'),
        assistant(1, '上一次的 Canvas 我看过了。'),
        user(2, '现在改成这样：{{VCPChatCanvas}}，对吗？{{VCPChatCanvas}}'),
    ],
    request: request({ answers: 'msg_u2' }),
    runtime: { canvas: { content: 'const shelf = "B-4";\nconsole.log(shelf);', path: 'D:\\Canvas\\shelf.js', errors: '' } },
});
add('canvas-closed', 'Canvas 窗口没开：占位符换成固定的说明。', ['canvas placeholder without a canvas'], {
    config: baseConfig(),
    history: [user(0, '看一下 {{VCPChatCanvas}}')],
    request: request({ answers: 'msg_u0' }),
});

add('context-window', 'Agent 限制了带入的消息条数：只带最近几条，且不能从孤立的工具结果开始；budget 与前缀估算随请求交给核心。', ['context message window', 'tool role messages', 'budget meta'], {
    config: baseConfig({ contextMessageWindowSize: '4', contextTokenLimit: '200000' }),
    settings: baseSettings({ enableContextCompaction: true }),
    history: [
        user(0, '第一条，不在窗口里。'),
        assistant(1, '', { tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'lookup', arguments: '{"q":"海边"}' } }] }),
        { role: 'tool', tool_call_id: 'call_a', content: '在架 2 册', id: 'msg_t2', timestamp: at(2) },
        { role: 'tool', tool_call_id: 'call_a', content: '窗口从这里开始会被跳过', id: 'msg_t3', timestamp: at(3) },
        assistant(4, '   ', { tool_calls: [{ id: 'call_b', type: 'function', function: { name: 'lookup', arguments: '{"q":"雾中"}' } }] }),
        { role: 'tool', tool_call_id: 'call_b', name: 'lookup', content: '在架 1 册', id: 'msg_t5', timestamp: at(5) },
        user(6, '所以两本都有？'),
    ],
    request: request({ answers: 'msg_u6' }),
});

// ---- 主窗口发送以外的入口：期望由 record-base.mjs 在旧 JS 链路（17d54fc1）上按该入口自己的写法录下 ----

const VOICE_APPEND = '当前处于语音模式中，你的回复应当口语化，内容简短直白。由于用户输入同样是语音识别模型构成，注意自主判断、理解其中的同音错别字或者错误语义识别。';
const bookWorkspace = { id: 'ws_books', alias: 'Books', path: 'D:\\Books', enabled: true, tree: { text: '书单.md\n目录/\n  A 区.txt', fileCount: 2, truncated: false, depth: 2, requestedDepth: 3, collapsedDirs: 0, omittedLines: 0 } };

add('voice-append', '语音窗口：提交方给的追加文字是提示词的最后一段，两端去空白，排在系统后缀规则之前，其中的工作区占位符一并展开；不论 Agent 设置都流式。', ['voice system prompt append'], {
    surface: 'voice',
    config: baseConfig({ streamOutput: false, conversationOverrides: { workspaceId: 'ws_books' } }),
    settings: baseSettings({ workspacePromptSettings: { enabled: true, maxChars: 5000, maxDepth: 3 } }),
    tavern: { version: 3, rules: [
        { id: 'u_sys', name: '系统后缀', type: 'system_suffix', content: '回答里不要出现书号。', enabled: true, scope: 'agent', wrap: false },
        { id: 'u_user', name: '用户后缀', type: 'user_suffix', content: '请用一句话回答。', enabled: true, scope: 'agent', wrap: false },
    ], officialOverrides: {} },
    history: chat,
    request: request({ answers: 'msg_u2', options: { systemPromptAppend: `\n  ${VOICE_APPEND}\n可查的目录：{{VCPChatWorkSpace}}  \n`, stream: true } }),
    runtime: { workspaces: [bookWorkspace] },
});
add('voice-append-desk-pet', '语音窗口而这个 Agent 的桌宠开着：追加文字之后，主进程的挂钩照常再加桌宠的几段说明。', ['voice system prompt append with desk pet'], {
    surface: 'voice',
    config: baseConfig(),
    history: chat,
    request: request({ answers: 'msg_u2', options: { systemPromptAppend: VOICE_APPEND, stream: true } }),
    runtime: { deskPet: { [AGENT]: pet() } },
});
add('voice-append-empty', '提交方给了空的追加文字、Agent 也没有系统提示词：桌宠的说明照常加，自成一条系统消息。', ['empty system prompt append'], {
    surface: 'voice',
    config: baseConfig({ systemPrompt: '' }),
    history: chat,
    request: request({ answers: 'msg_u2', options: { systemPromptAppend: '', stream: true } }),
    runtime: { deskPet: { [AGENT]: pet({ backendKind: 'sprite' }) } },
});
add('voice-append-only', 'Agent 没有系统提示词时，追加文字自己成为系统提示词（没有话题前缀）。', ['system prompt append without a system prompt'], {
    surface: 'voice',
    config: baseConfig({ systemPrompt: '' }),
    history: chat,
    request: request({ answers: 'msg_u2', options: { systemPromptAppend: VOICE_APPEND, stream: true } }),
});

add('continue-writing', '续写与心流锁心跳：窗口按设置里的 continueWritingPrompt 定好提示词交给核心，追加为最后一条用户消息，用户后缀规则落在它上面。', ['continue writing prompt from settings'], {
    surface: 'continue',
    config: baseConfig(),
    settings: baseSettings({ continueWritingPrompt: '[系统提示:] 接着往下说，不必复述。' }),
    tavern: { version: 3, rules: [{ id: 'u_user', name: '用户后缀', type: 'user_suffix', content: '请用一句话回答。', enabled: true, scope: 'agent', wrap: false }], officialOverrides: {} },
    history: [...chat, assistant(3, '可以，留到周五闭馆前。')],
    request: request({ prompt: '[系统提示:] 接着往下说，不必复述。' }),
});

// 话题创建时间的各种写法：`new Date(字符串)` 认得的都要写出“当前话题创建于”一行。
for (const [name, createdAt, note] of [
    ['created-at-slash', '2026/09/21 22:15:00', '斜杠分隔的本机时间'],
    ['created-at-space', '2026-09-21 22:15:00', '日期与时间之间是空格的本机时间'],
    ['created-at-rfc2822', 'Mon, 21 Sep 2026 14:15:00 GMT', 'RFC 2822'],
    ['created-at-to-string', 'Mon Sep 21 2026 22:15:00 GMT+0800 (中国标准时间)', 'Date.prototype.toString() 的输出'],
    ['created-at-locale', '9/21/2026, 10:15:00 PM', '美式写法带上下午'],
    ['created-at-digits', '1790000000000', '纯数字的毫秒串在 JS 里是无效日期，这一行不写'],
]) {
    add(name, `话题创建时间写成 ${createdAt}（${note}）。`, [`topic createdAt: ${note}`], {
        config: baseConfig({ topics: [{ id: TOPIC, name: '借书', createdAt }] }),
        history: chat,
        request: request({ answers: 'msg_u2' }),
    });
}

const json = value => JSON.stringify(value, null, 2);
fs.mkdirSync(OUT, { recursive: true });
// 期望文件按字节比对，夹具里的文本不能被 git 改换行。
fs.writeFileSync(path.join(OUT, '.gitattributes'), '* -text\n');
for (const [name, fixture] of Object.entries(fixtures)) {
    const dir = path.join(OUT, name);
    const appData = path.join(dir, 'app-data');
    // 只重写输入部分；录下的期望文件留着。
    fs.rmSync(appData, { recursive: true, force: true });
    const write = (file, value) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, json(value));
    };
    write(path.join(dir, 'fixture.json'), {
        description: fixture.description,
        covers: fixture.covers,
        tz: fixture.tz || 'Asia/Shanghai',
        // 期望是在旧链路的哪个入口上录的（record-base.mjs）；没写的是主窗口发送。
        ...(fixture.surface ? { surface: fixture.surface } : {}),
        request: fixture.request,
        runtime: { userDataRoot: ROOT, ...fixture.runtime },
    });
    write(path.join(appData, 'settings.json'), fixture.settings || baseSettings());
    write(path.join(appData, 'Agents', AGENT, 'config.json'), fixture.config);
    if (fixture.regexRules) write(path.join(appData, 'Agents', AGENT, 'regex_rules.json'), fixture.regexRules);
    write(path.join(appData, 'UserData', AGENT, 'topics', TOPIC, 'history.json'), fixture.history);
    if (fixture.tavern) write(path.join(appData, 'VCPChatTarven.json'), fixture.tavern);
    if (fixture.tavernOfficial) write(path.join(appData, 'VCPChatTarven.official.json'), fixture.tavernOfficial);
    if (fixture.songlist) write(path.join(appData, 'songlist.json'), fixture.songlist);
}
console.log(`${Object.keys(fixtures).length} 份夹具已写入 ${OUT}`);
