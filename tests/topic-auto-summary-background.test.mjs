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
