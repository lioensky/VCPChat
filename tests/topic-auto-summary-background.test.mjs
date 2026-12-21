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

function loadCreateStreamCapabilities() {
    const source = fs.readFileSync(path.join(rootDir, 'modules/renderer/mainChatSurfaceAdapter.js'), 'utf8');
    const begin = source.indexOf('function createStreamCapabilities(');
    const end = source.indexOf('/** Main-window composition owner.', begin);
    assert.ok(begin >= 0 && end > begin);
    return vm.runInNewContext(
        `${source.slice(begin, end)}; createStreamCapabilities`,
        {
            console,
            isSideChatChildTopicId: id => typeof id === 'string' && id.startsWith('sidechat_'),
        },
    );
}

test('streaming afterPersist triggers background single-chat summary without blocking compaction', async () => {
    const createCapabilities = loadCreateStreamCapabilities();
    const summaryCalls = [];
    const reports = [];
    let compactionFinished = false;
    let resolveSummary;
    const pendingSummary = new Promise(resolve => { resolveSummary = resolve; });

    const root = { ownerDocument: { defaultView: { chatAPI: {} } } };
    const capabilities = createCapabilities(root, {
        streamProjection: {},
        historyPersistence: {},
        messageRenderer: {},
        getSelection: () => ({ type: 'agent', id: 'agent-active' }),
        getTopicId: () => 'topic-active',
        reportError: (...args) => reports.push(args),
        chatManager: {
            hasStreamAdmissionRelay: () => false,
            attemptTopicSummarizationIfNeeded(target) {
                summaryCalls.push(target);
                return pendingSummary;
            },
            async finishStreamContextCompaction() {
                compactionFinished = true;
            },
        },
    });

    await capabilities.afterPersist({
        messageId: 'm1',
        terminal: { kind: 'completed' },
        finalized: { context: { agentId: 'agent-bg', topicId: 'topic-bg', isGroupMessage: false } },
    });

    assert.equal(compactionFinished, true);
    assert.deepEqual(structuredClone(summaryCalls), [{ agentId: 'agent-bg', topicId: 'topic-bg' }]);
    assert.equal(reports.length, 0);

    resolveSummary();

    // Side chat & group chat never trigger single-chat summary
    await capabilities.afterPersist({
        messageId: 'm2',
        terminal: { kind: 'completed' },
        finalized: { context: { agentId: 'agent-bg', topicId: 'sidechat_parent_1', isGroupMessage: false } },
    });
    await capabilities.afterPersist({
        messageId: 'm3',
        terminal: { kind: 'completed' },
        finalized: { context: { groupId: 'g1', agentId: 'agent-bg', topicId: 't-group', isGroupMessage: true } },
    });
    assert.equal(summaryCalls.length, 1);
});

test('streaming afterPersist catches summary rejection and sync throw cleanly', async () => {
    const createCapabilities = loadCreateStreamCapabilities();
    const reports = [];
    const root = { ownerDocument: { defaultView: { chatAPI: {} } } };

    for (const mode of ['throw', 'reject']) {
        const capabilities = createCapabilities(root, {
            streamProjection: {},
            historyPersistence: {},
            messageRenderer: {},
            getSelection: () => ({ type: 'agent', id: 'a1' }),
            getTopicId: () => 't1',
            reportError: (...args) => reports.push(args),
            chatManager: {
                hasStreamAdmissionRelay: () => false,
                attemptTopicSummarizationIfNeeded() {
                    if (mode === 'throw') throw new Error('sync boom');
                    return Promise.reject(new Error('async boom'));
                },
                async finishStreamContextCompaction() {},
            },
        });
        await capabilities.afterPersist({
            messageId: `m-${mode}`,
            terminal: { kind: 'completed' },
            finalized: { context: { agentId: 'a1', topicId: 't1', isGroupMessage: false } },
        });
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reports.length, 2);
});

test('preload exposes optional options parameter on saveAgentTopicTitle', () => {
    const preloadSource = fs.readFileSync(path.join(rootDir, 'preloads/api/chat.js'), 'utf8');
    assert.match(preloadSource, /saveAgentTopicTitle:\s*invoke\('save-agent-topic-title',\s*'agentId',\s*'topicId',\s*'newTitle',\s*'options'\)/);
});

test('save-agent-topic-title enforces onlyIfDefault atomically with zero writes when skipped', async () => {
    const source = fs.readFileSync(path.join(rootDir, 'modules/ipc/chatHandlers.js'), 'utf8');
    const begin = source.indexOf("    ipcMain.handle('save-agent-topic-title'");
    const end = source.indexOf("    ipcMain.handle('regenerate-agent-topic-title'", begin);
    assert.ok(begin >= 0 && end > begin);

    let handler;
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

    const ipcMain = {
        handle(channel, fn) {
            if (channel === 'save-agent-topic-title') handler = fn;
        },
    };
    const fsMock = {
        async pathExists() {
            return exists;
        },
    };

    vm.runInNewContext(source.slice(begin, end), {
        ipcMain,
        agentConfigManager: fakeManager,
        fs: fsMock,
        isUntitledTopicTitle: topicTitleInput.isUntitled,
        console,
    });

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

test('chatManager attemptTopicSummarizationIfNeeded deduplicates, avoids cross-talk, and preserves item shape', async () => {
    const source = fs.readFileSync(path.join(rootDir, 'modules/chatManager.js'), 'utf8');
    const begin = source.indexOf('    async function attemptTopicSummarizationIfNeeded(');
    const end = source.indexOf('    function createRequestTextOptions(', begin);
    assert.ok(begin >= 0 && end > begin);

    const makeHistory = () => [
        { role: 'user', content: '1' },
        { role: 'assistant', content: '2' },
        { role: 'user', content: '3' },
        { role: 'assistant', content: '4' },
    ];

    let selected = { type: 'agent', id: 'agent-front', name: 'Front', topics: [{ id: 't-front', name: '前台话题' }] };
    const savedCalls = [];
    const errorLogs = [];
    let getHistoryCalls = 0;
    let getConfigCalls = 0;
    let summarizeCalls = 0;
    let loadTopicListCalls = 0;
    let saveMode = 'ok';
    let releaseSummarize;
    const summarizeGate = new Promise(resolve => { releaseSummarize = resolve; });

    const attempt = vm.runInNewContext(
        `${source.slice(begin, end)}; attemptTopicSummarizationIfNeeded`,
        {
            globalThis: { topicTitleInput },
            inFlightTopicSummaries: new Set(),
            currentSelectedItemRef: {
                get: () => selected,
                set: next => { selected = next; },
            },
            currentTopicIdRef: { get: () => 't-front' },
            // 故意让内存引用滞后为空，验证未显式传入 history 时仍从权威 getHistory 读取
            currentChatHistoryRef: { get: () => [] },
            async getHistory() {
                getHistoryCalls += 1;
                return makeHistory();
            },
            electronAPI: {
                async getAgentConfig(id) {
                    getConfigCalls += 1;
                    return {
                        name: id === 'agent-bg' ? 'BgAgent' : 'Front',
                        topics: id === 'agent-bg'
                            ? [{ id: 't-bg', name: '新话题 20:45:05' }]
                            : [{ id: 't-front', name: '新话题 21:00:00' }],
                    };
                },
                async saveAgentTopicTitle(agentId, topicId, newTitle, opts) {
                    savedCalls.push({ agentId, topicId, newTitle, opts });
                    if (saveMode === 'skipped') {
                        return { success: false, skipped: true, error: '话题不存在或已被删除。', topics: [] };
                    }
                    return { success: true, topics: [{ id: topicId, name: newTitle }] };
                },
            },
            messageRenderer: {
                async summarizeTopicFromMessages() {
                    summarizeCalls += 1;
                    await summarizeGate;
                    return '后台自动命名';
                },
            },
            topicListManager: { loadTopicList() { loadTopicListCalls += 1; } },
            document: { getElementById: () => ({ classList: { contains: () => true } }) },
            console: {
                log() {},
                warn() {},
                error(...args) { errorLogs.push(args.join(' ')); },
            },
        },
    );

    // Partial target objects must not fall back to foreground selection
    await attempt({ agentId: 'agent-bg' });
    await attempt({ topicId: 't-bg' });
    await attempt({});
    assert.equal(getHistoryCalls, 0);
    assert.equal(getConfigCalls, 0);
    assert.equal(savedCalls.length, 0);

    const p1 = attempt({ agentId: 'agent-bg', topicId: 't-bg' });
    const p2 = attempt({ agentId: 'agent-bg', topicId: 't-bg' });
    releaseSummarize();
    await Promise.all([p1, p2]);

    assert.equal(summarizeCalls, 1);
    assert.deepEqual(structuredClone(savedCalls), [{
        agentId: 'agent-bg',
        topicId: 't-bg',
        newTitle: '后台自动命名',
        opts: { onlyIfDefault: true },
    }]);
    // Foreground flat object untouched
    assert.equal(selected.id, 'agent-front');
    assert.equal(selected.config, undefined);
    assert.deepEqual(structuredClone(selected.topics), [{ id: 't-front', name: '前台话题' }]);
    assert.equal(loadTopicListCalls, 0);

    // Foreground flat object keeps flat shape when its own topic updates
    await attempt({ agentId: 'agent-front', topicId: 't-front' });
    assert.equal(selected.config, undefined);
    assert.deepEqual(structuredClone(selected.topics), [{ id: 't-front', name: '后台自动命名' }]);
    assert.equal(loadTopicListCalls, 1);

    // skipped result stays silent even when error field is present
    saveMode = 'skipped';
    await attempt({ agentId: 'agent-front', topicId: 't-front' });
    assert.equal(errorLogs.length, 0);
});

test('chatManager filters system notices, blocks sidechat topics, and circuit-breaks repeated summary failures', async () => {
    const source = fs.readFileSync(path.join(rootDir, 'modules/chatManager.js'), 'utf8');
    const begin = source.indexOf('    async function attemptTopicSummarizationIfNeeded(');
    const end = source.indexOf('    function createRequestTextOptions(', begin);
    assert.ok(begin >= 0 && end > begin);

    let summarizeCalls = 0;
    let shouldSucceed = false;
    const retryState = new Map();
    const attempt = vm.runInNewContext(
        `${source.slice(begin, end)}; attemptTopicSummarizationIfNeeded`,
        {
            globalThis: { topicTitleInput },
            navigator: { platform: 'Win32' },
            inFlightTopicSummaries: new Set(),
            topicSummaryRetryState: retryState,
            currentSelectedItemRef: { get: () => null, set() {} },
            currentTopicIdRef: { get: () => null },
            async getHistory() { return []; },
            electronAPI: {
                async getAgentConfig() {
                    return { name: 'Nova', topics: [{ id: 't-retry', name: '新话题 09:00:00' }] };
                },
                async saveAgentTopicTitle(_a, topicId, newTitle) {
                    return { success: true, topics: [{ id: topicId, name: newTitle }] };
                },
            },
            messageRenderer: {
                async summarizeTopicFromMessages() {
                    summarizeCalls += 1;
                    return shouldSucceed ? '重试恢复标题' : null;
                },
            },
            topicListManager: { loadTopicList() {} },
            document: { getElementById: () => null },
            console: { log() {}, warn() {}, error() {} },
        },
    );

    // Sidechat child topics and system-inflated 4-item histories never invoke summarization
    const makeTurns = pairs => pairs.flatMap((_, idx) => [
        { role: 'user', content: `u${idx}` },
        { role: 'assistant', content: `a${idx}` },
    ]);
    await attempt({ agentId: '_Agent_1', topicId: 'sidechat_123_abc', history: makeTurns([1, 2]) });
    await attempt({
        agentId: '_Agent_1',
        topicId: 't-retry',
        history: [
            { role: 'user', content: 'u1' },
            { role: 'system', content: 'stream error 1' },
            { role: 'system', content: 'stream error 2' },
            { role: 'assistant', content: 'a1' },
        ],
    });
    assert.equal(summarizeCalls, 0);

    // Failure #1 at 4 effective messages: immediate same-turn re-trigger is throttled
    await attempt({ agentId: '_Agent_1', topicId: 't-retry', history: makeTurns([1, 2]) });
    await attempt({ agentId: '_agent_1', topicId: 't-retry', history: makeTurns([1, 2]) });
    assert.equal(summarizeCalls, 1);

    // Failure #2 at 6 effective messages, Failure #3 at 8 effective messages -> circuit breaker trips
    await attempt({ agentId: '_Agent_1', topicId: 't-retry', history: makeTurns([1, 2, 3]) });
    await attempt({ agentId: '_Agent_1', topicId: 't-retry', history: makeTurns([1, 2, 3, 4]) });
    assert.equal(summarizeCalls, 3);

    // Further turns do not hammer broken summary endpoint once 3 consecutive failures occurred
    shouldSucceed = true;
    await attempt({ agentId: '_Agent_1', topicId: 't-retry', history: makeTurns([1, 2, 3, 4, 5]) });
    assert.equal(summarizeCalls, 3);
});

test('stream-end title checks skip named topics before reading history and recheck before summarizing', async () => {
    const source = fs.readFileSync(path.join(rootDir, 'modules/chatManager.js'), 'utf8');
    const start = source.indexOf('    async function attemptTopicSummarizationIfNeeded(');
    const end = source.indexOf('    function createRequestTextOptions(', start);
    assert.ok(start >= 0 && end > start);
    const target = { agentId: 'bg', topicId: 't' };
    const history = [{ role: 'user' }, { role: 'assistant' }, { role: 'user' }, { role: 'assistant' }];
    const calls = [];
    let listed = 'Named topic';
    let saved = 'Renamed by hand';
    const attempt = vm.runInNewContext(source.slice(start, end) + '; attemptTopicSummarizationIfNeeded', {
        globalThis: { topicTitleInput },
        currentSelectedItemRef: { get: () => ({ id: 'front', type: 'agent' }) },
        currentTopicIdRef: { get: () => 'front-topic' },
        inFlightTopicSummaries: new Set(),
        topicSummaryRetryState: new Map(),
        async getHistory() {
            calls.push('history');
            return history;
        },
        electronAPI: {
            async getAgentTopics(id) {
                calls.push('topics/' + id);
                if (listed == null) throw Error('list unavailable');
                return [{ id: 't', name: listed }];
            },
            async getAgentConfig(id) {
                calls.push('config/' + id);
                return { topics: [{ id: 't', name: saved }] };
            },
            async saveAgentTopicTitle(id, topic, name, options) {
                calls.push([id, topic, name, options.onlyIfDefault]);
                return { success: true };
            },
        },
        messageRenderer: {
            async summarizeTopicFromMessages() {
                calls.push('summary');
                return 'Generated title';
            },
        },
        console: { error(...args) { throw Error(args.join(' ')); } },
    });
    // Already named: one topic-list read, no history copy.
    await attempt(target);
    assert.deepEqual(calls.splice(0), ['topics/bg']);
    // Listed as untitled but renamed meanwhile: the fresh config still wins.
    listed = '新话题 1';
    await attempt(target);
    assert.deepEqual(calls.splice(0), ['topics/bg', 'history', 'config/bg']);
    // The list read fails: fall back to the original path.
    listed = null;
    saved = '新话题 2';
    await attempt(target);
    const write = ['bg', 't', 'Generated title', true];
    assert.deepEqual(calls.splice(0), ['topics/bg', 'history', 'config/bg', 'summary', write]);
    // An explicit history skips the pre-check.
    await attempt({ ...target, history });
    assert.deepEqual(calls, ['config/bg', 'summary', write]);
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
