import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, '..');
const topicTitleInput = require('../modules/shared/topicTitleInput');

test('preload exposes optional options parameter on saveAgentTopicTitle', () => {
    const preloadSource = fs.readFileSync(path.join(rootDir, 'preloads/api/chat.js'), 'utf8');
    assert.match(preloadSource, /saveAgentTopicTitle:\s*invoke\('save-agent-topic-title',\s*'agentId',\s*'topicId',\s*'newTitle',\s*'options'\)/);
});

test('save-agent-topic-title enforces onlyIfDefault atomically with zero writes when skipped', async t => {
    // 窗口里的改名（IPC）与主进程的自动命名共用这一个保存函数
    const source = fs.readFileSync(path.join(rootDir, 'modules/ipc/chatHandlers.js'), 'utf8');
    assert.match(source, /ipcMain\.handle\('save-agent-topic-title', \(event, agentId, topicId, newTitle, options = \{\}\) => \(\s*saveAgentTopicTitle\(agentId, topicId, newTitle, options\)/);

    let writeCount = 0;
    let exists = true;
    let storedConfig = {
        name: 'Nova',
        topics: [
            { id: 't-default-empty', name: '' },
            { id: 't-default-main', name: '主要对话' },
            { id: 't-default-time', name: '新话题 20:45:05' },
            { id: 't-default-num', name: '新话题 1' },
            { id: 't-custom-prefix', name: '新话题规范讨论' },
            { id: 't-custom', name: '代码审查' },
        ],
    };

    const fakeManager = {
        getAgentPaths: () => ({ configPath: '/fake/config.json' }),
        async runAgentOperation(_agentId, op) {
            return await op();
        },
        async readAgentConfig() {
            return structuredClone(storedConfig);
        },
        async writeAgentConfig(_agentId, next, opts) {
            assert.equal(opts?.requireExisting, true);
            writeCount += 1;
            storedConfig = structuredClone(next);
        },
    };
    const { createAgentTopicTitleSaver } = require('../modules/services/agentTopicTitle.js');
    const save = createAgentTopicTitleSaver({ agentConfigManager: fakeManager, pathExists: async () => exists });
    const originalError = console.error;
    console.error = () => {};
    t.after(() => { console.error = originalError; });
    const handler = (_event, ...args) => save(...args);

    assert.equal(typeof handler, 'function');

    // Blank title rejected
    const blankRes = await handler({}, 'a1', 't-default-time', '   ');
    assert.equal(blankRes.success, false);
    assert.equal(writeCount, 0);

    // Zero-width / control-only title & path-traversal segments rejected before touching lock/disk
    for (const badTitle of ['\u200B', '\uFEFF\n\t', '\u0000\u0007']) {
        const zwRes = await handler({}, 'a1', 't-default-time', badTitle);
        assert.equal(zwRes.success, false);
    }
    for (const [badAgent, badTopic] of [['..', 't-default-time'], ['../other', 't-default-time'], ['a1', '../t'], [123, 't-default-time']]) {
        const segRes = await handler({}, badAgent, badTopic, '合法标题');
        assert.equal(segRes.success, false);
    }
    assert.equal(writeCount, 0);

    // Default titles are renamed
    for (const tid of ['t-default-empty', 't-default-main', 't-default-time', 't-default-num']) {
        const res = await handler({}, 'a1', tid, `标题_${tid}`, { onlyIfDefault: true });
        assert.equal(res.success, true);
    }
    assert.equal(writeCount, 4);

    // Non-default (including "新话题规范讨论") skip with zero writes
    for (const tid of ['t-custom-prefix', 't-custom']) {
        const res = await handler({}, 'a1', tid, '不应覆盖', { onlyIfDefault: true });
        assert.equal(res.success, false);
        assert.equal(res.skipped, true);
    }
    // Missing topic returns skipped with human-readable error for manual rename UI
    const missingRes = await handler({}, 'a1', 't-missing', '不应覆盖', { onlyIfDefault: true });
    assert.equal(missingRes.success, false);
    assert.equal(missingRes.skipped, true);
    assert.equal(missingRes.error, '话题不存在或已被删除。');
    assert.equal(writeCount, 4);

    // Manual rename (no options) still overrides custom title
    const manualRes = await handler({}, 'a1', 't-custom', '新手动名');
    assert.equal(manualRes.success, true);
    assert.equal(writeCount, 5);
    assert.equal(storedConfig.topics.find(t => t.id === 't-custom').name, '新手动名');

    // Deleted agent returns error without writing
    exists = false;
    const deletedRes = await handler({}, 'a1', 't-custom', '复活尝试', { onlyIfDefault: true });
    assert.equal(deletedRes.success, false);
    assert.equal(deletedRes.error, 'AGENT_DELETED');
    assert.equal(writeCount, 5);
});

test('topicSummarizer returns null on failure/timeout/untitled instead of fallback placeholder', async () => {
    const source = fs.readFileSync(path.join(rootDir, 'modules/topicSummarizer.js'), 'utf8');
    let mockResponse = { ok: true, async json() { return { choices: [{ message: { content: '调试总结' } }] }; } };

    const context = {
        window: {
            chatAPI: {
                async loadSettings() {
                    return { vcpServerUrl: 'http://127.0.0.1:6005', vcpApiKey: 'k', userName: 'Spike' };
                },
            },
        },
        globalThis: {
            vcpServerRoutes: { vcpChatUrl: base => `${base}/v1/chat/completions` },
            topicTitleInput,
        },
        fetch: async () => mockResponse,
        AbortController,
        setTimeout,
        clearTimeout,
        console: { log() {}, warn() {}, error() {} },
    };
    vm.runInNewContext(source, context);

    const msgs = [
        { role: 'user', content: '看截图' },
        { role: 'assistant', content: '收到' },
        { role: 'user', content: '再查一次' },
        { role: 'assistant', content: '好的' },
    ];

    assert.equal(await context.window.summarizeTopicFromMessages(msgs, 'Nova'), '调试总结');

    // AI returning untitled placeholder must yield null (avoid locking topic)
    mockResponse = { ok: true, async json() { return { choices: [{ message: { content: '主要对话' } }] }; } };
    assert.equal(await context.window.summarizeTopicFromMessages(msgs, 'Nova'), null);

    mockResponse = { ok: true, async json() { return { choices: [{ message: { content: '新话题' } }] }; } };
    assert.equal(await context.window.summarizeTopicFromMessages(msgs, 'Nova'), null);

    mockResponse = { ok: true, async json() { return { choices: [{ message: { content: '标题：新话题 12:00:00' } }] }; } };
    assert.equal(await context.window.summarizeTopicFromMessages(msgs, 'Nova'), null);

    // Reasoning <think> blocks (multiline, inline, and truncated unclosed) never leak "think" as title
    mockResponse = { ok: true, async json() { return { choices: [{ message: { content: '<think>\n分析用户意图...\n</think>\n1. 架构重构方案' } }] }; } };
    assert.equal(await context.window.summarizeTopicFromMessages(msgs, 'Nova'), '架构重构方案');

    mockResponse = { ok: true, async json() { return { choices: [{ message: { content: '<think>内联思考</think>标题：アニメ感想2026' } }] }; } };
    assert.equal(await context.window.summarizeTopicFromMessages(msgs, 'Nova'), 'アニメ感想2026');

    mockResponse = { ok: true, async json() { return { choices: [{ message: { content: '<think>未闭合被截断的思考内容' } }] }; } };
    assert.equal(await context.window.summarizeTopicFromMessages(msgs, 'Nova'), null);

    // Non-CJK scripts, CJK Ext/end-of-block chars, and surrogate pairs truncate on code-point boundary
    mockResponse = { ok: true, async json() { return { choices: [{ message: { content: '한국어공부노트정리' } }] }; } };
    assert.equal(await context.window.summarizeTopicFromMessages(msgs, 'Nova'), '한국어공부노트정리');

    mockResponse = { ok: true, async json() { return { choices: [{ message: { content: '龦龥𠮷'.repeat(6) } }] }; } };
    assert.equal(Array.from(await context.window.summarizeTopicFromMessages(msgs, 'Nova')).length, 12);

    // System error notices do not inflate message count to 4
    mockResponse = { ok: true, async json() { return { choices: [{ message: { content: '不应触发' } }] }; } };
    assert.equal(await context.window.summarizeTopicFromMessages([
        { role: 'user', content: '问题' },
        { role: 'system', content: '流错误 1' },
        { role: 'system', content: '流错误 2' },
        { role: 'assistant', content: '回答' },
    ], 'Nova'), null);

    // HTTP failure returns null rather than "(备用)"
    mockResponse = { ok: false, status: 502, async text() { return 'bad gateway'; } };
    assert.equal(await context.window.summarizeTopicFromMessages(msgs, 'Nova'), null);

    // AbortError timeout returns null and clears timer
    let clearedCount = 0;
    const timeoutErrors = [];
    const timeoutContext = {
        ...context,
        fetch: async (_url, init) => {
            assert.ok(init.signal);
            const err = new Error('aborted');
            err.name = 'AbortError';
            throw err;
        },
        setTimeout: () => 42,
        clearTimeout: id => {
            assert.equal(id, 42);
            clearedCount += 1;
        },
        console: {
            log() {},
            warn() {},
            error(...args) { timeoutErrors.push(args.join(' ')); },
        },
    };
    vm.runInNewContext(source, timeoutContext);
    assert.equal(await timeoutContext.window.summarizeTopicFromMessages(msgs, 'Nova'), null);
    assert.equal(clearedCount, 1);
    assert.ok(timeoutErrors.some(msg => msg.includes('timed out')));
});

// 自动命名在主进程（modules/services/topicAutoTitle.js），由聊天核心的结束帧触发，不需要窗口。
function autoTitleRig(overrides = {}) {
    const { createTopicAutoTitle } = require('../modules/services/topicAutoTitle.js');
    const state = {
        clock: 1_000_000,
        configs: { 'agent-bg': { name: 'BgAgent', topics: [{ id: 't-bg', name: '新话题 20:45:05' }] } },
        history: [
            { role: 'user', content: '1' }, { role: 'assistant', content: '2' },
            { role: 'user', content: '3' }, { role: 'assistant', content: '4' },
        ],
        settings: { vcpServerUrl: 'http://vcp', vcpApiKey: 'k', userName: '小明', topicSummaryModel: 'm' },
        answer: async () => '后台自动命名',
        save: async (_agentId, topicId, title) => ({ success: true, topics: [{ id: topicId, name: title }] }),
        calls: { history: 0, config: 0, generate: [], saved: [], errors: [] },
    };
    const title = createTopicAutoTitle({
        readHistory: async () => { state.calls.history += 1; return state.history; },
        readAgentConfig: async id => { state.calls.config += 1; return structuredClone(state.configs[id]); },
        readSettings: async () => state.settings,
        generate: async (...args) => { state.calls.generate.push(args); return state.answer(); },
        saveTitle: async (...args) => { state.calls.saved.push(args); return state.save(...args); },
        now: () => state.clock,
        logger: { error: (...args) => state.calls.errors.push(args.join(' ')) },
        ...overrides,
    });
    return { title, state };
}

test('main-process auto title deduplicates, needs a full target, and saves only over a default name', async () => {
    const { title, state } = autoTitleRig();
    for (const target of [{ agentId: 'agent-bg' }, { topicId: 't-bg' }, {}, undefined]) await title.attempt(target);
    assert.deepEqual([state.calls.history, state.calls.config], [0, 0]);

    let release;
    const gate = new Promise(resolve => { release = resolve; });
    state.answer = async () => { await gate; return '<think>想一想</think>\n1. 标题：后台自动命名！'; };
    const first = title.attempt({ agentId: 'agent-bg', topicId: 't-bg' });
    const second = title.attempt({ agentId: 'agent-bg', topicId: 't-bg' });
    release();
    assert.deepEqual(await Promise.all([first, second]), [{ titled: true, title: '后台自动命名' }, { titled: false }]);
    assert.equal(state.calls.generate.length, 1);
    assert.deepEqual(state.calls.saved, [['agent-bg', 't-bg', '后台自动命名', { onlyIfDefault: true }]]);
    // 给模型的素材：最近四条，说话人用用户名与助手名；请求记在这个话题的调用轨迹下
    assert.deepEqual(state.calls.generate[0], [
        '小明: 1\nBgAgent: 2\n小明: 3\nBgAgent: 4',
        { vcpUrl: 'http://vcp', vcpApiKey: 'k', topicSummaryModel: 'm' },
        { agentId: 'agent-bg', topicId: 't-bg' },
    ]);

    // 期间已被用户改名：保存跳过，不算失败，也不报错
    state.save = async () => ({ success: false, skipped: true, error: '话题不存在或已被删除。', topics: [] });
    assert.deepEqual(await title.attempt({ agentId: 'agent-bg', topicId: 't-bg' }), { titled: false });
    assert.deepEqual(state.calls.errors, []);
});

test('main-process auto title skips named, deleted and side-chat topics before reading history', async () => {
    const { title, state } = autoTitleRig();
    state.configs['agent-bg'].topics = [{ id: 't-bg', name: '已经起好的名字' }];
    await title.attempt({ agentId: 'agent-bg', topicId: 't-bg' });
    await title.attempt({ agentId: 'agent-bg', topicId: 't-gone' });
    await title.attempt({ agentId: 'agent-bg', topicId: 'sidechat_1_ab' });
    assert.equal(state.calls.history, 0);
    assert.equal(state.calls.generate.length, 0);

    // 不到两轮对话不命名；系统消息、思考占位与压缩快照不算对话
    state.configs['agent-bg'].topics = [{ id: 't-bg', name: '新话题 1' }];
    state.history = [
        { role: 'system', content: 'notice' }, { role: 'user', content: '1' }, { role: 'assistant', content: '2' },
        { role: 'assistant', content: '', isThinking: true },
        { role: 'user', content: 'ck', contextCompaction: { kind: 'vchat-context-checkpoint', version: 1, checkpoint: 'x' } },
        { role: 'user', content: '3' },
    ];
    await title.attempt({ agentId: 'agent-bg', topicId: 't-bg' });
    assert.equal(state.calls.generate.length, 0);
    state.history.push({ role: 'assistant', content: '4' });
    assert.equal((await title.attempt({ agentId: 'agent-bg', topicId: 't-bg' })).titled, true);
    assert.equal(state.calls.generate[0][0], '小明: 1\nBgAgent: 2\n小明: 3\nBgAgent: 4');
});

test('main-process auto title backs off after failures and gives up after three', async () => {
    const { title, state } = autoTitleRig();
    const target = { agentId: 'agent-bg', topicId: 't-bg' };
    state.answer = async () => '新话题 12:00:00'; // 模型回了个默认名：无效
    await title.attempt(target);
    assert.equal(state.calls.generate.length, 1);
    assert.equal(state.calls.saved.length, 0);

    // 没有新的一轮、也没过冷却：不再请求
    await title.attempt(target);
    assert.equal(state.calls.generate.length, 1);
    // 过了冷却再试；多了一轮对话也再试
    state.clock += 60_000;
    await title.attempt(target);
    assert.equal(state.calls.generate.length, 2);
    state.history = [...state.history, { role: 'user', content: '5' }, { role: 'assistant', content: '6' }];
    state.answer = async () => { throw new Error('network down'); };
    await title.attempt(target);
    assert.equal(state.calls.generate.length, 3);
    assert.equal(state.calls.errors.length, 1);
    // 三次失败后不再试
    state.clock += 600_000;
    state.answer = async () => '终于有标题';
    await title.attempt(target);
    assert.equal(state.calls.generate.length, 3);

    // 没配置服务器或密钥：不请求，也不计失败
    const unconfigured = autoTitleRig();
    unconfigured.state.settings = { vcpServerUrl: '' };
    await unconfigured.title.attempt(target);
    unconfigured.state.settings = { vcpServerUrl: 'http://vcp', vcpApiKey: 'k' };
    assert.equal((await unconfigured.title.attempt(target)).titled, true);
});

test('main-process title cleaning keeps letters and digits of any script and truncates by code point', () => {
    const { cleanTitle } = require('../modules/services/topicAutoTitle.js');
    assert.equal(cleanTitle('  \n标题: 架构重构方案。\n解释'), '架构重构方案');
    assert.equal(cleanTitle('アニメ感想 2026!'), 'アニメ感想 2026');
    assert.equal(Array.from(cleanTitle('𠮷'.repeat(20))).length, 12);
    assert.equal(cleanTitle('<think>只有思考'), null);
    assert.equal(cleanTitle('新话题 12:00:00'), null);
    assert.equal(cleanTitle('！！！'), null);
    assert.equal(cleanTitle(null), null);
});

test('Windows uppercase _Agent_* directory emits canonical casing and refreshes topicListManager', async () => {
    const os = require('node:os');
    const fsp = require('node:fs/promises');
    const AgentConfigManager = require('../modules/utils/agentConfigManager');

    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'vcp-agent-case-'));
    try {
        const canonicalId = '_Agent_1770792877589_1770792877590';
        const agentDir = path.join(tmpRoot, canonicalId);
        await fsp.mkdir(agentDir, { recursive: true });
        await fsp.writeFile(
            path.join(agentDir, 'config.json'),
            JSON.stringify({ name: 'Nova', topics: [{ id: 't1', name: '新话题 10:00:00' }] }, null, 2),
        );

        const manager = new AgentConfigManager(tmpRoot);
        const emitted = [];
        manager.on('agent-config-updated', (id, cfg) => emitted.push({ id, topics: cfg.topics }));

        await manager.runAgentOperation(canonicalId.toLowerCase(), async () => {
            const cfg = await manager.readAgentConfig(canonicalId);
            cfg.topics[0].name = '大小写对齐标题';
            await manager.writeAgentConfig(canonicalId.toLowerCase(), cfg, { requireExisting: true });
        });

        assert.equal(emitted.length, 1);
        if (process.platform === 'win32') {
            assert.equal(emitted[0].id, canonicalId);
        }

        // Also verify topicListManager.onAgentTopicsChanged tolerates case differences on Windows
        const tlmSource = fs.readFileSync(path.join(rootDir, 'modules/topicListManager.js'), 'utf8');
        const begin = tlmSource.indexOf('    function isSameAgentId(');
        const end = tlmSource.indexOf('    function findTopicListItem(', begin);
        assert.ok(begin >= 0 && end > begin);

        let loadCalls = 0;
        const onChanged = vm.runInNewContext(
            `${tlmSource.slice(begin, end)}; onAgentTopicsChanged`,
            {
                navigator: { platform: 'Win32' },
                itemListManager: { refreshUnreadCounts() {} },
                currentSelectedItemRef: { get: () => ({ type: 'agent', id: canonicalId }) },
                managedItemKey: `agent:${canonicalId}`,
                availableTopics: [{ id: 't1', name: '新话题 10:00:00' }],
                buildTopicsSignature: list => JSON.stringify(list.map(t => [t.id, t.name])),
                isTopicSurfaceVisible: () => true,
                draggingTopic: false,
                isInlineTitleEditing: () => false,
                snapshotDirty: false,
                loadTopicList() { loadCalls += 1; },
            },
        );
        onChanged({ itemType: 'agent', itemId: canonicalId.toLowerCase(), topics: [{ id: 't1', name: '大小写对齐标题' }] });
        assert.equal(loadCalls, 1);
    } finally {
        await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
});
