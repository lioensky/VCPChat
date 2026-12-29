import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { chatManager, findAgentTopic } from '../modules/chatManager.js';

const require = createRequire(import.meta.url);
function installSideEffectMocks() {
    const origLoad = Module._load;
    const noop = () => {};
    Module._load = function patched(request, parent, isMain) {
        if (request === '../modelUsageTracker' || request.endsWith('/modelUsageTracker')) {
            return { recordModelUsage: async () => {} };
        }
        if (request === '../agentMood' || request.endsWith('/agentMood')) {
            return { observeAgentMood: () => ({ chunk: noop, finish: noop }), teeCall: a => a };
        }
        if (request === '../modelTrajectory' || request.endsWith('/modelTrajectory')) {
            return {
                beginTrajectoryCall: () => ({ chunk: noop, finish: noop }),
                normalizeUsage: u => u,
                sessionKeyFromContext: () => 'test',
                sourceFromContext: () => 'test',
            };
        }
        return origLoad.call(this, request, parent, isMain);
    };
}

installSideEffectMocks();
const AgentConfigManager = require('../modules/utils/agentConfigManager.js');
const { createChatCoreHost } = require('../modules/services/chatCoreHost.js');
const { createTopicSubmission } = require('../modules/services/topicSubmission.js');
const {
    PluginAgentOperationService,
    TOPIC_COMMANDS,
    createGuestInviteCoordinator,
} = require('../modules/services/pluginAgentOperationService.js');
const chatDataServiceApi = require('../modules/services/chatDataService/index.js');

function loadChatHandlersWithMockElectron() {
    const origLoad = Module._load;
    const handlers = new Map();
    const mockElectron = {
        ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
        dialog: {},
        BrowserWindow: class {},
    };
    Module._load = function patched(request, parent, isMain) {
        if (request === 'electron') return mockElectron;
        return origLoad.call(this, request, parent, isMain);
    };
    try {
        const resolved = require.resolve('../modules/ipc/chatHandlers.js');
        delete require.cache[resolved];
        return require('../modules/ipc/chatHandlers.js');
    } finally {
        Module._load = origLoad;
    }
}

const { updateAgentTopicGuests } = loadChatHandlersWithMockElectron();

const makeAgent = (id, name, extra = {}) => ({
    id, type: 'agent', name, avatarUrl: `/${id}.png`, ...extra,
});
const hostBase = makeAgent('host', 'HostAgent');
const guestA = makeAgent('guest-a', 'GuestAgent');
const guestB = makeAgent('guest-b', 'CriticAgent');
const guestC = makeAgent('guest-c', 'HelperAgent');
const baseAgents = [hostBase, guestA, guestB, guestC];

const writeJson = (file, value) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
};

const readJson = file => JSON.parse(readFileSync(file, 'utf8'));

function messageText(msg) {
    if (typeof msg?.content === 'string') return msg.content;
    if (Array.isArray(msg?.content)) {
        return msg.content.map(part => (typeof part === 'string' ? part : part?.text || '')).join('');
    }
    return '';
}

function extractInviteCap(body) {
    const sys = messageText(body?.messages?.[0]);
    const match = sys.match(/turn_token="(hg_[0-9a-f]{64})"/);
    return match ? match[1] : null;
}

async function waitFor(predicate, label, timeoutMs = 12000, stepMs = 40) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const value = await predicate();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, stepMs));
    }
    throw new Error(`Timed out waiting for: ${label}`);
}

function initComposerHarness({ allowedGuests = [], loadedAgents = baseAgents, updateImpl, submitImpl } = {}) {
    const dom = new JSDOM('<!doctype html><html><body><div id="chatMessages"></div><textarea id="messageInput"></textarea></body></html>');
    const { document } = dom.window;
    const prevDocument = globalThis.document;
    globalThis.document = document;
    const messageInput = document.getElementById('messageInput');
    const chatMessagesDiv = document.getElementById('chatMessages');
    let selected = {
        ...hostBase,
        config: { topics: [{ id: 'topic-1', name: 'Route A', allowedGuests: [...allowedGuests] }] },
    };
    let history = [];
    let attached = [];
    const calls = [];
    const toasts = [];
    const contextSets = [];
    const loadedConfigUpdates = [];
    const electronAPI = {
        chatCoreCommand: async (...args) => {
            calls.push(['command', ...args]);
            return submitImpl ? submitImpl(...args) : { success: true, id: 'entry-1' };
        },
        updateAgentTopicGuests: updateImpl === null ? undefined : async (...args) => {
            calls.push(['updateGuests', ...args]);
            return updateImpl ? updateImpl(...args) : { success: true, allowedGuests: args[2] };
        },
        setTopicUnread: async () => ({ success: true }),
    };
    chatManager.init({
        chatContext: { setSelectedItem: next => contextSets.push(next) },
        chatRepository: {},
        historyMutationAuthority: { settled: async () => true },
        electronAPI,
        uiHelper: {
            showToastNotification: (msg, type) => toasts.push({ msg, type }),
            autoResizeTextarea() {},
            openModal() {},
        },
        modules: {
            messageRenderer: null,
            itemListManager: {
                getLoadedItems: () => loadedAgents,
                updateLoadedItemConfig: (...args) => loadedConfigUpdates.push(args),
                refreshUnreadCounts() {},
            },
            topicListManager: { markTopicReadInMemory() {} },
            groupRenderer: null,
            streamManager: null,
            interruptHandler: null,
        },
        refs: {
            currentSelectedItemRef: { get: () => selected, set: next => { selected = next; } },
            currentTopicIdRef: { get: () => 'topic-1' },
            currentChatHistoryRef: { get: () => history, set: next => { history = next; } },
            attachedFilesRef: { get: () => attached, set: next => { attached = next; } },
            globalSettingsRef: { get: () => ({ vcpServerUrl: 'http://127.0.0.1:1', userName: 'Tester' }) },
        },
        elements: { chatMessagesDiv, messageInput },
        mainRendererFunctions: { updateAttachmentPreview() {}, updateSendButtonState() {} },
    });
    chatManager.setSendGate(null);
    return {
        dom,
        messageInput,
        calls,
        toasts,
        contextSets,
        loadedConfigUpdates,
        getSelected: () => selected,
        close: () => {
            globalThis.document = prevDocument;
            dom.window.close();
        },
    };
}

function createFakeSseServer(handler) {
    const requests = [];
    const interrupts = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', async () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (req.url === '/v1/interrupt') {
                interrupts.push({ url: req.url, body, receivedAt: Date.now() });
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end('{}');
                return;
            }
            const entry = { index: requests.length + 1, url: req.url, body, receivedAt: Date.now() };
            requests.push(entry);
            try {
                await handler(entry, res, requests);
            } catch (error) {
                if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { message: error.message } }));
            }
        });
    });
    return {
        requests,
        interrupts,
        async listen() {
            await new Promise((resolve, reject) => {
                server.listen(0, '127.0.0.1', err => (err ? reject(err) : resolve()));
            });
            return server.address().port;
        },
        close: () => new Promise(resolve => server.close(resolve)),
    };
}

function sendSseDelta(res, content) {
    if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
}

function endSse(res) {
    if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: [DONE]\n\n');
    res.end();
}

async function createRealCoreEnv(t, { prefix, agents, topics, backendHandler }) {
    const appData = mkdtempSync(path.join(os.tmpdir(), prefix));
    const agentsRoot = path.join(appData, 'Agents');
    const userDataRoot = path.join(appData, 'UserData');
    const sse = createFakeSseServer(backendHandler);
    let lifecycle = null;
    let host = null;
    let coordinator = null;
    let stopFinish = null;
    const viewAbort = new AbortController();
    let viewTask = Promise.resolve();
    t.after(async () => {
        viewAbort.abort();
        await viewTask;
        stopFinish?.();
        coordinator?.dispose();
        host?.stop();
        await lifecycle?.stop();
        await sse.close();
        rmSync(appData, { recursive: true, force: true });
        assert.equal(existsSync(appData), false, `sandbox ${appData} must be removed`);
    });
    const backendPort = await sse.listen();

    writeJson(path.join(appData, 'settings.json'), {
        vcpServerUrl: `http://127.0.0.1:${backendPort}`,
        vcpApiKey: 'route-a-test-key',
    });
    for (const a of agents) {
        writeJson(path.join(agentsRoot, a.id, 'config.json'), {
            id: a.id,
            name: a.name,
            model: `${a.id}-model`,
            streamOutput: true,
            systemPrompt: `You are {{AgentName}}.`,
            ...(a.id === 'host' ? { topics } : {}),
        });
    }
    for (const tp of topics) {
        writeJson(path.join(userDataRoot, 'host', 'topics', tp.id, 'history.json'), []);
    }

    lifecycle = new chatDataServiceApi.ChatDataServiceLifecycle({
        appDataPath: appData,
        notifyEnabled: false,
        tantivyEnabled: false,
        logger: { info() {}, warn() {}, error() {} },
    });
    const client = await lifecycle.start();
    assert.ok(client, 'vcp_chat_data_service.exe must start cleanly');
    await client.chatRuntime({
        userDataRoot, agentsRoot, music: { song: null }, systemAppend: {}, projectHome: {}, utcOffsets: [[0, 480]],
    });

    const finishedEvents = [];
    host = createChatCoreHost({
        ipcMain: { handle() {} },
        getService: () => ({ client, lifecycle, state: { status: 'ready' } }),
        getWindow: () => null,
        hooks: { emit() {} },
        logger: { info() {}, warn() {}, error() {} },
    });
    stopFinish = host.onFinished(ev => finishedEvents.push(ev));

    const agentConfigManager = new AgentConfigManager(agentsRoot);
    const submission = createTopicSubmission({ getChatCore: () => host });
    coordinator = createGuestInviteCoordinator({
        core: host,
        agentConfigManager,
        submission,
        updateGuests: updateAgentTopicGuests,
        logger: { info() {}, warn() {}, error() {} },
    });
    const pluginService = new PluginAgentOperationService({
        agentDir: agentsRoot,
        userDataDir: userDataRoot,
        agentConfigManager,
        historyMutationQueue: {
            async read() { return []; },
            async mutate() { throw new Error('unexpected historyMutationQueue.mutate'); },
            async replace() { throw new Error('unexpected historyMutationQueue.replace'); },
        },
        appDataRoot: appData,
        logger: { info() {}, warn() {}, error() {} },
        guestInviteCoordinator: coordinator,
    });

    // Subscribe to Scope::Topics window SSE stream to verify inviteCap never leaks to renderer view.
    const viewFramesRaw = [];
    viewTask = (async () => {
        const { port, viewToken } = lifecycle.handshake;
        const resp = await fetch(`http://127.0.0.1:${port}/v1/chat/view`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${viewToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                topics: topics.map(tp => ({ ownerType: 'agent', ownerId: 'host', topicId: tp.id })),
                intervalMs: 16,
            }),
            signal: viewAbort.signal,
        });
        assert.equal(resp.ok, true);
        let buf = '';
        for await (const chunk of resp.body.pipeThrough(new TextDecoderStream())) {
            buf += chunk;
            for (let end; (end = buf.indexOf('\n\n')) >= 0;) {
                const ev = buf.slice(0, end);
                buf = buf.slice(end + 2);
                if (ev.startsWith('data:')) viewFramesRaw.push(ev.slice(5));
            }
        }
    })().catch(() => {});

    return {
        appData,
        agentsRoot,
        userDataRoot,
        sse,
        lifecycle,
        client,
        host,
        finishedEvents,
        agentConfigManager,
        submission,
        coordinator,
        pluginService,
        viewFramesRaw,
        hostConfigPath: () => path.join(agentsRoot, 'host', 'config.json'),
        historyPath: topicId => path.join(userDataRoot, 'host', 'topics', topicId, 'history.json'),
        readHostTopics: () => readJson(path.join(agentsRoot, 'host', 'config.json')).topics,
        readTopicGuests: topicId => readJson(path.join(agentsRoot, 'host', 'config.json')).topics.find(x => x.id === topicId)?.allowedGuests || [],
        readHistory: topicId => readJson(path.join(userDataRoot, 'host', 'topics', topicId, 'history.json')),
    };
}

// ---------------------------------------------------------------------------
// 1. Channel 1 frontend contract & updateAgentTopicGuests
// ---------------------------------------------------------------------------

test('Channel 1: real user !request @Guest merges allowedGuests, syncs all 3 memory stores, and submits speakers', async t => {
    const h = initComposerHarness({ allowedGuests: [guestC.id] });
    t.after(() => h.close());

    h.messageInput.value = 'Please ask @CriticAgent and @HostAgent and @GuestAgent to join';
    await chatManager.handleSendMessage();

    assert.equal(h.calls.length, 2);
    assert.deepEqual(h.calls[0], ['updateGuests', 'host', 'topic-1', [guestC.id, guestB.id, guestA.id]]);
    assert.equal(h.calls[1][0], 'command');
    assert.equal(h.calls[1][1], 'submit');
    assert.deepEqual(h.calls[1][2].speakers, [guestB.id, hostBase.id, guestA.id]);
    assert.equal(h.messageInput.value, '');

    // All three in-memory stores must reflect the updated allowedGuests.
    assert.deepEqual(findAgentTopic(h.getSelected(), 'topic-1').allowedGuests, [guestC.id, guestB.id, guestA.id]);
    assert.ok(h.contextSets.length >= 1);
    assert.deepEqual(findAgentTopic(h.contextSets[0], 'topic-1').allowedGuests, [guestC.id, guestB.id, guestA.id]);
    assert.deepEqual(findAgentTopic(h.contextSets.at(-1), 'topic-1').allowedGuests, [guestC.id, guestB.id, guestA.id]);
    assert.ok(h.loadedConfigUpdates.length >= 1);
    assert.equal(h.loadedConfigUpdates[0][0], 'host');
    assert.equal(h.loadedConfigUpdates[0][1], 'agent');
    assert.deepEqual(h.loadedConfigUpdates[0][2].topics.find(x => x.id === 'topic-1').allowedGuests, [guestC.id, guestB.id, guestA.id]);
    assert.deepEqual(h.loadedConfigUpdates.at(-1)[2].topics.find(x => x.id === 'topic-1').allowedGuests, [guestC.id, guestB.id, guestA.id]);
});

test('Channel 1: truthy request (data-send) never auto-admits new guests; only already-admitted speakers pass', async t => {
    const h = initComposerHarness({ allowedGuests: [guestA.id] });
    t.after(() => h.close());

    await chatManager.handleSendMessage('@CriticAgent hello');
    assert.equal(h.calls.filter(c => c[0] === 'updateGuests').length, 0);
    assert.equal(Object.hasOwn(h.calls[0][2], 'speakers'), false);

    await chatManager.handleSendMessage({ content: '@GuestAgent and @CriticAgent', attachments: [] });
    assert.equal(h.calls.filter(c => c[0] === 'updateGuests').length, 0);
    assert.deepEqual(h.calls[1][2].speakers, [guestA.id]);
});

test('Channel 1: @Host only, already-admitted guest, duplicate names, and Markdown code never call updateGuests', async t => {
    const dupAgents = [...baseAgents, makeAgent('dup-guest', guestA.name)];
    const h = initComposerHarness({ allowedGuests: [guestC.id], loadedAgents: dupAgents });
    t.after(() => h.close());

    h.messageInput.value = 'Hey @HostAgent only';
    await chatManager.handleSendMessage();
    assert.equal(h.calls.filter(c => c[0] === 'updateGuests').length, 0);
    assert.equal(Object.hasOwn(h.calls.at(-1)[2], 'speakers'), false);

    h.messageInput.value = 'Hey @HelperAgent already allowed';
    await chatManager.handleSendMessage();
    assert.equal(h.calls.filter(c => c[0] === 'updateGuests').length, 0);
    assert.deepEqual(h.calls.at(-1)[2].speakers, [guestC.id]);

    h.messageInput.value = 'Ambiguous @GuestAgent';
    await chatManager.handleSendMessage();
    assert.equal(h.calls.filter(c => c[0] === 'updateGuests').length, 0);
    assert.equal(Object.hasOwn(h.calls.at(-1)[2], 'speakers'), false);

    for (const sample of [
        '```md\n@CriticAgent\n```',
        '> ~~~\n> @CriticAgent\n> ~~~',
        '- ```\n  @CriticAgent\n  ```',
        '    @CriticAgent',
        '\t@CriticAgent',
        'inline `@CriticAgent` only',
    ]) {
        h.messageInput.value = sample;
        await chatManager.handleSendMessage();
    }
    assert.equal(h.calls.filter(c => c[0] === 'updateGuests').length, 0);
    for (const call of h.calls.slice(3)) {
        assert.equal(Object.hasOwn(call[2], 'speakers'), false);
    }
});

test('Channel 1: updateAgentTopicGuests failure or missing API preserves draft and aborts submit', async t => {
    const hFail = initComposerHarness({
        updateImpl: async () => ({ success: false, error: 'disk denied' }),
    });
    t.after(() => hFail.close());
    hFail.messageInput.value = '@GuestAgent check this';
    await chatManager.handleSendMessage();
    assert.equal(hFail.calls.filter(c => c[0] === 'command').length, 0);
    assert.equal(hFail.messageInput.value, '@GuestAgent check this');
    assert.equal(hFail.toasts.at(-1)?.type, 'error');
    assert.match(hFail.toasts.at(-1)?.msg, /disk denied/);

    const hMiss = initComposerHarness({ updateImpl: null });
    t.after(() => hMiss.close());
    hMiss.messageInput.value = '@CriticAgent please';
    await chatManager.handleSendMessage();
    assert.equal(hMiss.calls.filter(c => c[0] === 'command').length, 0);
    assert.equal(hMiss.messageInput.value, '@CriticAgent please');
    assert.equal(hMiss.toasts.at(-1)?.type, 'error');
    assert.match(hMiss.toasts.at(-1)?.msg, /接口不可用/);
});

test('updateAgentTopicGuests enforces path safety, Windows reserved names, host exclusion, dedup and merge', async t => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'vcp-hg-upd-'));
    t.after(() => {
        rmSync(root, { recursive: true, force: true });
        assert.equal(existsSync(root), false);
    });
    writeJson(path.join(root, 'host', 'config.json'), {
        id: 'host', name: 'HostAgent', topics: [{ id: 't1', allowedGuests: ['guest-c'] }],
    });
    const mgr = new AgentConfigManager(root);

    for (const badArgs of [
        ['../evil', 't1', ['guest-a']],
        ['host', 'bad/topic', ['guest-a']],
        ['host', 't1', ['CON']],
        ['host', 't1', ['nul']],
        ['host', 't1', ['guest-a.']],
        ['host', 't1', [' guest-a']],
    ]) {
        const res = await updateAgentTopicGuests(mgr, ...badArgs);
        assert.equal(res.success, false, JSON.stringify(badArgs));
    }

    const merged = await updateAgentTopicGuests(mgr, 'host', 't1', ['HOST', 'guest-a', 'GUEST-A', 'guest-b'], { merge: true });
    assert.deepEqual(merged, { success: true, allowedGuests: ['guest-c', 'guest-a', 'guest-b'] });
    const replaced = await updateAgentTopicGuests(mgr, 'host', 't1', ['host', 'guest-b'], { merge: false });
    assert.deepEqual(replaced, { success: true, allowedGuests: ['guest-b'] });
    const missingTopic = await updateAgentTopicGuests(mgr, 'host', 'no-such-topic', ['guest-a']);
    assert.equal(missingTopic.success, false);
});

// ---------------------------------------------------------------------------
// 2. Unit-level negative authorization matrix for coordinator & topicSubmission
// ---------------------------------------------------------------------------

test('InviteGuest coordinator rejects forged identity, guest turns, heartbeats, invalid args and settled/replayed tokens', async () => {
    assert.equal(TOPIC_COMMANDS.has('InviteGuest'), true);
    const active = new Map();
    const finishListeners = new Set();
    const submitCalls = [];
    const updateCalls = [];
    const core = {
        getActiveTurn: id => active.get(id) || null,
        findActiveTurnByInviteCap: tok => {
            for (const item of active.values()) {
                if (item.inviteCap === tok) {
                    const { inviteCap: _drop, ...safe } = item;
                    return safe;
                }
            }
            return null;
        },
        onFinished: fn => { finishListeners.add(fn); return () => finishListeners.delete(fn); },
    };
    const agentConfigManager = {
        normalizeId: id => String(id).toLowerCase(),
        readAgentConfig: async id => (['guest-a', 'guest-b'].includes(id) ? { id, name: id } : { error: 'not found' }),
    };
    const coordinator = createGuestInviteCoordinator({
        core,
        agentConfigManager,
        submission: { submit: async payload => { submitCalls.push(payload); return { success: true }; } },
        updateGuests: async (...args) => { updateCalls.push(args); return { success: true, allowedGuests: args[3] }; },
        logger: { info() {}, warn() {}, error() {} },
    });

    const hostTurn = {
        replyId: 'r-host',
        topic: { ownerType: 'agent', ownerId: 'host', topicId: 't1' },
        speaker: null,
        questionId: 'u1',
        entryId: 'e1',
        phase: 'streaming',
        inviteCap: 'hg_host_token',
    };
    const guestTurn = { ...hostTurn, replyId: 'r-guest', speaker: 'guest-a', inviteCap: 'hg_guest_token' };
    const heartbeatTurn = { ...hostTurn, replyId: 'r-hb', questionId: null, inviteCap: 'hg_hb_token' };
    const groupTurn = { ...hostTurn, replyId: 'r-grp', topic: { ownerType: 'group', ownerId: 'g1', topicId: 'gt1' }, inviteCap: 'hg_grp_token' };
    for (const item of [hostTurn, guestTurn, heartbeatTurn, groupTurn]) active.set(item.replyId, item);

    // Wrong / missing / non-host / guest / heartbeat / group turns
    await assert.rejects(() => coordinator.stageInvite({ args: { guests: ['guest-a'] } }), /turn_token/);
    await assert.rejects(() => coordinator.stageInvite({ args: { turn_token: 'hg_wrong', guests: ['guest-a'] } }), /无效/);
    await assert.rejects(() => coordinator.stageInvite({ args: { turn_token: 'hg_guest_token', guests: ['guest-b'] } }), /访客回合/);
    await assert.rejects(() => coordinator.stageInvite({ args: { turn_token: 'hg_hb_token', guests: ['guest-a'] } }), /新鲜用户轮次/);
    await assert.rejects(() => coordinator.stageInvite({ args: { turn_token: 'hg_grp_token', guests: ['guest-a'] } }), /单聊主场/);

    // Invalid guest payloads MUST NOT consume the token
    await assert.rejects(() => coordinator.stageInvite({ args: { turn_token: 'hg_host_token', guests: [] } }), /guests/);
    await assert.rejects(() => coordinator.stageInvite({ args: { turn_token: 'hg_host_token', guests: ['host'] } }), /不能为空/);
    await assert.rejects(() => coordinator.stageInvite({ args: { turn_token: 'hg_host_token', guests: ['../bad'] } }), /非法/);
    await assert.rejects(() => coordinator.stageInvite({ args: { turn_token: 'hg_host_token', guests: ['missing-agent'] } }), /不可用/);
    await assert.rejects(() => coordinator.stageInvite({ args: { turn_token: 'hg_host_token', guests: ['guest-a'], return_to_host: 'yes' } }), /布尔值/);
    await assert.rejects(() => coordinator.stageInvite({ args: { turn_token: 'hg_host_token', guests: ['guest-a'], prompt: 'x'.repeat(2001) } }), /2000/);

    // Forged context/caller/topic_id/owner_id fields are completely ignored; token binds to host/t1
    const staged = await coordinator.stageInvite({
        args: {
            turn_token: 'hg_host_token',
            guests: ['host', 'guest-a', 'guest-a', 'guest-b'],
            prompt: '  review please  ',
            return_to_host: true,
            caller_name: 'FakeCaller',
            sender_id: 'evil',
            sender_name: 'Evil',
            topic_id: 'victim-topic',
            owner_id: 'victim-host',
            maid: 'victim-maid',
            valet: 'victim-valet',
            _vcpContext: { ownerId: 'victim-host', topicId: 'victim-topic' },
        },
        executionContext: { vcpContext: { ownerId: 'victim-host', topicId: 'victim-topic' } },
    });
    assert.deepEqual(staged, {
        success: true,
        staged: true,
        hostAgentId: 'host',
        topicId: 't1',
        guests: ['guest-a', 'guest-b'],
        returnToHost: true,
        willRunAfterTurn: true,
    });
    assert.equal(updateCalls.length, 0);
    assert.equal(submitCalls.length, 0);

    // Same-turn replay rejected
    await assert.rejects(() => coordinator.stageInvite({ args: { turn_token: 'hg_host_token', guests: ['guest-a'] } }), /已使用/);

    // Settle as completed -> merges & submits with returnToHost suffix; re-settlement is a no-op
    active.delete('r-host');
    for (const fn of finishListeners) fn({ id: 'r-host', topic: hostTurn.topic, phase: 'completed' });
    await settle();
    assert.equal(updateCalls.length, 1);
    assert.deepEqual(updateCalls[0].slice(1), ['host', 't1', ['guest-a', 'guest-b'], { merge: true }]);
    assert.equal(submitCalls.length, 1);
    assert.deepEqual(submitCalls[0], {
        scope: { itemType: 'agent', itemId: 'host', topicId: 't1' },
        triggerPolicy: 'reply',
        speakers: ['guest-a', 'guest-b', 'host'],
        invitePrompt: 'review please',
    });
    // Settled token cannot be reused
    await assert.rejects(() => coordinator.stageInvite({ args: { turn_token: 'hg_host_token', guests: ['guest-a'] } }), /无效|已结束/);
    coordinator.dispose();
});

test('topicSubmission never forwards speakers on single-chat messages carrying message payload', async () => {
    const sent = [];
    const submission = createTopicSubmission({
        getChatCore: () => ({ command: async (name, body) => { sent.push({ name, body }); return { success: true, id: 'e1' }; } }),
    });
    await submission.submit({
        scope: { itemType: 'agent', itemId: 'host', topicId: 't1' },
        message: { id: 'm1', role: 'user', content: 'hi' },
        triggerPolicy: 'reply',
        speakers: ['guest-a'],
    });
    assert.equal(Object.hasOwn(sent[0].body, 'speakers'), false);
});

// ---------------------------------------------------------------------------
// 3. Real Release vcp_chat_data_service.exe E2E & negative security suite
// ---------------------------------------------------------------------------

test('Real EXE E2E Channel 1: @Guest auto-admits, persists isGuestMessage, and flips perspectives bidirectionally', { timeout: 30000 }, async t => {
    const env = await createRealCoreEnv(t, {
        prefix: 'vcp-ra-ch1-',
        agents: [hostBase, guestA],
        topics: [{ id: 'topic-1', name: 'Channel 1 E2E', createdAt: 1798510000000, allowedGuests: [] }],
        backendHandler: (req, res) => {
            const agentId = req.body?.vcpchatExtensions?.requestContext?.agentId;
            if (req.index === 1) sendSseDelta(res, 'Host initial assessment.');
            else if (agentId === 'guest-a') sendSseDelta(res, 'GuestA independent opinion.');
            else sendSseDelta(res, 'Host follow-up after guest.');
            endSse(res);
        },
    });

    const h = initComposerHarness({
        allowedGuests: [],
        loadedAgents: [hostBase, guestA],
        updateImpl: (hostId, topicId, guests) => updateAgentTopicGuests(env.agentConfigManager, hostId, topicId, guests),
        submitImpl: (_cmd, body) => env.host.command('submit', body),
    });
    t.after(() => h.close());

    h.messageInput.value = 'Let us hear @HostAgent and @GuestAgent';
    const sendRes = await chatManager.handleSendMessage();
    assert.equal(sendRes?.success, true, JSON.stringify({ sendRes, toasts: h.toasts, calls: h.calls }));

    assert.deepEqual(env.readTopicGuests('topic-1'), ['guest-a']);
    await waitFor(() => env.sse.requests.length >= 2 && env.readHistory('topic-1').length >= 3
        && env.readHistory('topic-1').every(m => m.role === 'user' || m.finishReason === 'completed'),
    'host and guest replies persisted');

    const [hostReq1, guestReq] = env.sse.requests;
    assert.equal(hostReq1.body.vcpchatExtensions.requestContext.agentId, 'host');
    assert.equal(guestReq.body.vcpchatExtensions.requestContext.isGuestMessage, true);
    assert.equal(guestReq.body.vcpchatExtensions.requestContext.hostAgentId, 'host');
    assert.equal(guestReq.body.vcpchatExtensions.requestContext.agentId, 'guest-a');
    // Host -> Guest perspective flip: host reply becomes role: 'user' with topic-host attribution prefix.
    const hostMsgInGuestReq = guestReq.body.messages.find(m => messageText(m).includes('Host initial assessment.'));
    assert.ok(hostMsgInGuestReq, 'guest request must contain host message');
    assert.equal(hostMsgInGuestReq.role, 'user');
    assert.match(messageText(hostMsgInGuestReq), /话题主.*HostAgent/);

    // Guest persisted metadata
    const hist = env.readHistory('topic-1');
    const savedGuest = hist.find(m => m.agentId === 'guest-a');
    assert.ok(savedGuest);
    assert.equal(savedGuest.isGuestMessage, true);
    assert.equal(savedGuest.isGroupMessage, false);
    assert.equal(savedGuest.hostAgentId, 'host');
    assert.equal(savedGuest.content, 'GuestA independent opinion.');

    // Next plain user turn goes back to host; verify Guest -> Host perspective flip.
    h.messageInput.value = 'Host please synthesize now';
    await chatManager.handleSendMessage();
    await waitFor(() => env.sse.requests.length >= 3, 'third host follow-up request');
    const hostReq2 = env.sse.requests[2];
    assert.equal(hostReq2.body.vcpchatExtensions.requestContext.agentId, 'host');
    assert.equal(hostReq2.body.vcpchatExtensions.requestContext.isGuestMessage, undefined);
    const ownInHostReq = hostReq2.body.messages.find(m => messageText(m).includes('Host initial assessment.'));
    const guestInHostReq = hostReq2.body.messages.find(m => messageText(m).includes('GuestA independent opinion.'));
    assert.equal(ownInHostReq?.role, 'assistant');
    assert.equal(guestInHostReq?.role, 'user');
    assert.match(messageText(guestInHostReq), /访客.*GuestAgent/);
});

test('Real EXE E2E Channel 2: natural language -> inviteCap (Host-only) -> InviteGuest stages zero-write -> completes -> guest replies', { timeout: 30000 }, async t => {
    const holdHost = Promise.withResolvers();
    let hostReqEntered = Promise.withResolvers();
    const env = await createRealCoreEnv(t, {
        prefix: 'vcp-ra-ch2-',
        agents: [hostBase, guestA],
        topics: [{ id: 'topic-1', name: 'Channel 2 E2E', createdAt: 1798510000000, allowedGuests: [] }],
        backendHandler: async (req, res) => {
            if (req.index === 1) {
                sendSseDelta(res, 'Let me invite a reviewer after finishing this turn.');
                hostReqEntered.resolve(req);
                await holdHost.promise;
                endSse(res);
                return;
            }
            sendSseDelta(res, 'GuestA review reply via Channel 2.');
            endSse(res);
        },
    });

    const submitted = await env.host.command('submit', {
        topic: { ownerType: 'agent', ownerId: 'host', topicId: 'topic-1' },
        message: { id: 'u-nl-1', role: 'user', content: 'Please bring someone in to review the plan.' },
        trigger: 'reply',
    });
    assert.equal(submitted.success, true);

    const firstReq = await hostReqEntered.promise;
    const cap = extractInviteCap(firstReq.body);
    assert.ok(cap && /^hg_[0-9a-f]{64}$/.test(cap), `expected valid inviteCap in messages[0], got ${cap}`);
    assert.match(messageText(firstReq.body.messages[0]), /\[Host-Guest Turn Token\]/);

    await waitFor(() => env.host.findActiveTurnByInviteCap(cap), 'chatCoreHost receives inviteCap in Scope::Host');
    // Confirm getActiveTurn / findActiveTurnByInviteCap never leak inviteCap itself.
    const snap = env.host.findActiveTurnByInviteCap(cap);
    assert.equal('inviteCap' in snap, false);
    assert.equal('inviteCap' in env.host.getActiveTurn(snap.replyId), false);

    // Stage InviteGuest through PluginAgentOperationService with forged identity fields.
    const stageRes = await env.pluginService.processTopicCommand({
        command: 'InviteGuest',
        turn_token: cap,
        guests: ['guest-a'],
        prompt: 'Please review the plan concisely.',
        return_to_host: false,
        caller_name: 'Spoofed',
        topic_id: 'other-topic',
        owner_id: 'other-host',
        _vcpContext: { ownerId: 'other-host', topicId: 'other-topic' },
    }, { vcpContext: { ownerId: 'other-host', topicId: 'other-topic' } });
    assert.deepEqual(stageRes, {
        success: true,
        staged: true,
        hostAgentId: 'host',
        topicId: 'topic-1',
        guests: ['guest-a'],
        returnToHost: false,
        willRunAfterTurn: true,
    });

    // CRITICAL: before host turn completes, disk allowedGuests is STILL empty and guest has NOT been called.
    assert.deepEqual(env.readTopicGuests('topic-1'), []);
    assert.equal(env.sse.requests.length, 1);

    // Same-turn replay must fail.
    await assert.rejects(
        () => env.pluginService.processTopicCommand({ command: 'InviteGuest', turn_token: cap, guests: ['guest-a'] }),
        /已使用/,
    );

    // Release host turn -> coordinator merges allowedGuests and submits speakers: ['guest-a'] with no message.
    holdHost.resolve();
    await waitFor(() => env.sse.requests.length >= 2 && env.readHistory('topic-1').length >= 3
        && env.readHistory('topic-1').every(m => m.role === 'user' || m.finishReason === 'completed'),
    'guest turn completed after host turn');

    assert.deepEqual(env.readTopicGuests('topic-1'), ['guest-a']);
    const guestReq = env.sse.requests[1];
    assert.equal(guestReq.body.vcpchatExtensions.requestContext.isGuestMessage, true);
    assert.equal(guestReq.body.vcpchatExtensions.requestContext.agentId, 'guest-a');
    assert.equal(guestReq.body.vcpchatExtensions.requestContext.hostAgentId, 'host');
    assert.equal(extractInviteCap(guestReq.body), null, 'guest outbound turn must not receive inviteCap');
    assert.match(JSON.stringify(guestReq.body.messages), /Please review the plan concisely\./);

    const hist = env.readHistory('topic-1');
    assert.equal(hist.length, 3);
    assert.equal(hist[2].isGuestMessage, true);
    assert.equal(hist[2].hostAgentId, 'host');
    assert.equal(hist[2].agentId, 'guest-a');
    assert.equal(hist[2].content, 'GuestA review reply via Channel 2.');

    // Scope::Topics window SSE frames must NEVER expose inviteCap or the token.
    const joinedViews = env.viewFramesRaw.join('\n');
    assert.equal(joinedViews.includes('inviteCap'), false);
    assert.equal(joinedViews.includes(cap), false);

    // Token is dead after turn completion.
    await assert.rejects(
        () => env.pluginService.processTopicCommand({ command: 'InviteGuest', turn_token: cap, guests: ['guest-a'] }),
        /无效|已结束/,
    );
});

test('Real EXE E2E negative matrix: assistant @Guest, guest turn, Flowlock heartbeat, asyncResultDelivery, cancel & fail', { timeout: 30000 }, async t => {
    const cancelHold = Promise.withResolvers();
    const cancelEntered = Promise.withResolvers();
    const failHold = Promise.withResolvers();
    const failEntered = Promise.withResolvers();
    let mode = 'assistant-mention';
    const env = await createRealCoreEnv(t, {
        prefix: 'vcp-ra-neg-',
        agents: [hostBase, guestA, guestB],
        topics: [
            { id: 't-neg', name: 'Negative Matrix', createdAt: 1798510000000, allowedGuests: [] },
            { id: 't-guest', name: 'Guest NoCap', createdAt: 1798510000000, allowedGuests: ['guest-a'] },
            { id: 't-cancel', name: 'Cancel Test', createdAt: 1798510000000, allowedGuests: [] },
            { id: 't-fail', name: 'Fail Test', createdAt: 1798510000000, allowedGuests: [] },
        ],
        backendHandler: async (req, res) => {
            if (mode === 'assistant-mention') {
                sendSseDelta(res, 'I think @GuestAgent and @CriticAgent could help.');
                endSse(res);
                return;
            }
            if (mode === 'cancel') {
                sendSseDelta(res, 'Partial before cancel.');
                cancelEntered.resolve(req);
                await cancelHold.promise;
                endSse(res);
                return;
            }
            if (mode === 'fail') {
                failEntered.resolve(req);
                await failHold.promise;
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { message: 'Injected upstream failure' } }));
                return;
            }
            sendSseDelta(res, 'No-cap reply.');
            endSse(res);
        },
    });

    // ① Assistant ordinary reply containing @Guest does not trigger guest or mutate allowedGuests.
    await env.host.command('submit', {
        topic: { ownerType: 'agent', ownerId: 'host', topicId: 't-neg' },
        message: { id: 'u-am', role: 'user', content: 'Say something.' },
        trigger: 'reply',
    });
    await waitFor(() => env.readHistory('t-neg').length === 2 && env.readHistory('t-neg')[1].finishReason === 'completed', 'assistant mention done');
    await new Promise(r => setTimeout(r, 150));
    assert.equal(env.sse.requests.length, 1);
    assert.deepEqual(env.readTopicGuests('t-neg'), []);

    // ② Guest turn (even with fresh user message + speakers: ['guest-a']) does NOT mint inviteCap.
    mode = 'nocap';
    await env.host.command('submit', {
        topic: { ownerType: 'agent', ownerId: 'host', topicId: 't-guest' },
        message: { id: 'u-g', role: 'user', content: '@GuestAgent speak' },
        trigger: 'reply',
        speakers: ['guest-a'],
    });
    await waitFor(() => env.sse.requests.length === 2 && env.readHistory('t-guest').length === 2, 'guest turn done');
    assert.equal(extractInviteCap(env.sse.requests[1].body), null);
    assert.equal(messageText(env.sse.requests[1].body.messages[0]).includes('[Host-Guest Turn Token]'), false);

    // ③ Flowlock heartbeat ([系统提示:], no message) does NOT mint inviteCap.
    await env.host.command('submit', {
        topic: { ownerType: 'agent', ownerId: 'host', topicId: 't-neg' },
        trigger: 'reply',
        prompt: '[系统提示:] 请继续执行巡检',
        immediate: true,
    });
    await waitFor(() => env.sse.requests.length === 3 && env.readHistory('t-neg').length === 3, 'heartbeat done');
    assert.equal(extractInviteCap(env.sse.requests[2].body), null);

    // ④ asyncResultDelivery (role: assistant, 后台任务, unlessSent) does NOT mint inviteCap.
    await env.host.command('submit', {
        topic: { ownerType: 'agent', ownerId: 'host', topicId: 't-neg' },
        message: { id: 'a-bg', role: 'assistant', name: '后台任务', content: 'Task finished.' },
        trigger: 'reply',
        unlessSent: true,
    });
    await waitFor(() => env.sse.requests.length === 4 && env.readHistory('t-neg').length === 5
        && env.readHistory('t-neg')[4].finishReason === 'completed', 'async delivery done');
    assert.equal(extractInviteCap(env.sse.requests[3].body), null);

    // ⑥ Direct submit with unadmitted guest rejected by real EXE.
    await assert.rejects(
        () => env.client.chat('submit', {
            topic: { ownerType: 'agent', ownerId: 'host', topicId: 't-neg' },
            trigger: 'reply',
            speakers: ['guest-b'],
        }),
        error => error?.code === 'INVALID_REQUEST' && /指定的访客未获准进入当前话题/.test(error.message),
    );

    // ⑤ Cancelled turn after stageInvite -> no dirty write, no ghost guest reply, token dead.
    mode = 'cancel';
    await env.host.command('submit', {
        topic: { ownerType: 'agent', ownerId: 'host', topicId: 't-cancel' },
        message: { id: 'u-can', role: 'user', content: 'Invite someone please.' },
        trigger: 'reply',
    });
    const cancelReq = await cancelEntered.promise;
    const cancelCap = extractInviteCap(cancelReq.body);
    assert.ok(cancelCap);
    await waitFor(() => env.host.findActiveTurnByInviteCap(cancelCap), 'cancelCap active');
    const cStage = await env.pluginService.processTopicCommand({ command: 'InviteGuest', turn_token: cancelCap, guests: ['guest-a'] });
    assert.equal(cStage.staged, true);
    await env.host.command('stop', { topic: { ownerType: 'agent', ownerId: 'host', topicId: 't-cancel' } });
    cancelHold.resolve();
    await waitFor(() => env.finishedEvents.some(e => e.topic?.topicId === 't-cancel' && e.phase === 'cancelled'), 'cancel settled');
    await new Promise(r => setTimeout(r, 200));
    assert.deepEqual(env.readTopicGuests('t-cancel'), []);
    assert.equal(env.readHistory('t-cancel').some(m => m.isGuestMessage), false);
    assert.equal(env.sse.interrupts.length, 1, 'stop should emit /v1/interrupt');
    assert.equal(env.sse.requests.length, 5, JSON.stringify(env.sse.requests.map(r => ({
        i: r.index, url: r.url, ctx: r.body?.vcpchatExtensions?.requestContext, model: r.body?.model, keys: Object.keys(r.body || {}),
    }))));
    await assert.rejects(() => env.pluginService.processTopicCommand({ command: 'InviteGuest', turn_token: cancelCap, guests: ['guest-a'] }), /无效|已结束/);

    // ⑤ Failed turn after stageInvite -> no dirty write, no ghost guest reply, token dead.
    mode = 'fail';
    await env.host.command('submit', {
        topic: { ownerType: 'agent', ownerId: 'host', topicId: 't-fail' },
        message: { id: 'u-fail', role: 'user', content: 'Invite someone please.' },
        trigger: 'reply',
    });
    const failReq = await failEntered.promise;
    const failCap = extractInviteCap(failReq.body);
    assert.ok(failCap);
    await waitFor(() => env.host.findActiveTurnByInviteCap(failCap), 'failCap active');
    const fStage = await env.pluginService.processTopicCommand({ command: 'InviteGuest', turn_token: failCap, guests: ['guest-b'] });
    assert.equal(fStage.staged, true);
    failHold.resolve();
    await waitFor(() => env.finishedEvents.some(e => e.topic?.topicId === 't-fail' && e.phase === 'failed'), 'fail settled');
    await new Promise(r => setTimeout(r, 200));
    assert.deepEqual(env.readTopicGuests('t-fail'), []);
    assert.equal(env.readHistory('t-fail').some(m => m.isGuestMessage), false);
    assert.equal(env.sse.requests.length, 6, JSON.stringify(env.sse.requests.map(r => ({
        i: r.index, ctx: r.body?.vcpchatExtensions?.requestContext, msg0: messageText(r.body?.messages?.at(-1)).slice(0, 60),
    }))));
    await assert.rejects(() => env.pluginService.processTopicCommand({ command: 'InviteGuest', turn_token: failCap, guests: ['guest-b'] }), /无效|已结束/);

    // Scope::Topics must never leak any inviteCap token across the entire negative matrix.
    const joinedViews = env.viewFramesRaw.join('\n');
    assert.equal(joinedViews.includes('inviteCap'), false);
    assert.equal(joinedViews.includes(cancelCap), false);
    assert.equal(joinedViews.includes(failCap), false);
});

test('Real EXE E2E concurrency: two simultaneous host topics isolate turn_token with zero cross-talk', { timeout: 30000 }, async t => {
    const holdAlpha = Promise.withResolvers();
    const holdBeta = Promise.withResolvers();
    const entered = {};
    const env = await createRealCoreEnv(t, {
        prefix: 'vcp-ra-conc-',
        agents: [hostBase, guestA, guestB],
        topics: [
            { id: 't-alpha', name: 'Alpha', createdAt: 1798510000000, allowedGuests: [] },
            { id: 't-beta', name: 'Beta', createdAt: 1798510000000, allowedGuests: [] },
        ],
        backendHandler: async (req, res) => {
            const ctx = req.body?.vcpchatExtensions?.requestContext;
            if (ctx?.agentId === 'host' && ctx?.topicId === 't-alpha') {
                sendSseDelta(res, 'Alpha host reply.');
                entered.alpha = req;
                await holdAlpha.promise;
                endSse(res);
                return;
            }
            if (ctx?.agentId === 'host' && ctx?.topicId === 't-beta') {
                sendSseDelta(res, 'Beta host reply.');
                entered.beta = req;
                await holdBeta.promise;
                endSse(res);
                return;
            }
            sendSseDelta(res, `Guest ${ctx?.agentId} on ${ctx?.topicId}.`);
            endSse(res);
        },
    });

    await Promise.all([
        env.host.command('submit', { topic: { ownerType: 'agent', ownerId: 'host', topicId: 't-alpha' }, message: { id: 'ua', role: 'user', content: 'Bring reviewer A.' }, trigger: 'reply' }),
        env.host.command('submit', { topic: { ownerType: 'agent', ownerId: 'host', topicId: 't-beta' }, message: { id: 'ub', role: 'user', content: 'Bring critic B.' }, trigger: 'reply' }),
    ]);
    await waitFor(() => entered.alpha && entered.beta, 'both concurrent host requests open');

    const capAlpha = extractInviteCap(entered.alpha.body);
    const capBeta = extractInviteCap(entered.beta.body);
    assert.ok(capAlpha && capBeta && capAlpha !== capBeta);

    await waitFor(() => env.host.findActiveTurnByInviteCap(capAlpha) && env.host.findActiveTurnByInviteCap(capBeta), 'both tokens visible in Host view');
    assert.equal(env.host.findActiveTurnByInviteCap(capAlpha).topic.topicId, 't-alpha');
    assert.equal(env.host.findActiveTurnByInviteCap(capBeta).topic.topicId, 't-beta');

    // Stage capAlpha with forged topic_id: 't-beta' -> MUST bind to t-alpha only!
    const resAlpha = await env.pluginService.processTopicCommand({
        command: 'InviteGuest', turn_token: capAlpha, guests: ['guest-a'], topic_id: 't-beta', owner_id: 'spoof',
    });
    const resBeta = await env.pluginService.processTopicCommand({
        command: 'InviteGuest', turn_token: capBeta, guests: ['guest-b'], topic_id: 't-alpha', owner_id: 'spoof',
    });
    assert.equal(resAlpha.topicId, 't-alpha');
    assert.equal(resBeta.topicId, 't-beta');

    holdAlpha.resolve();
    holdBeta.resolve();
    await waitFor(() => env.readHistory('t-alpha').length === 3 && env.readHistory('t-beta').length === 3
        && env.readHistory('t-alpha').every(m => m.role === 'user' || m.finishReason === 'completed')
        && env.readHistory('t-beta').every(m => m.role === 'user' || m.finishReason === 'completed'),
    'both topics finished with respective guests');

    assert.deepEqual(env.readTopicGuests('t-alpha'), ['guest-a']);
    assert.deepEqual(env.readTopicGuests('t-beta'), ['guest-b']);
    assert.equal(env.readHistory('t-alpha')[2].agentId, 'guest-a');
    assert.equal(env.readHistory('t-beta')[2].agentId, 'guest-b');
});
