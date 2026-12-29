import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import {
    describeGuestAgent,
    findAgentTopic,
    resolveDirectGuestMentionSpeakers,
    resolveGuestMentionSpeakers,
} from '../modules/chatManager.js';
import { createChatCoreClient } from '../modules/renderer/chatCoreClient.js';
import { createMainChatDomBindings } from '../modules/renderer/mainChatDomBindings.js';
import { createMessageContextMenu } from '../modules/renderer/messageContextMenu.js';
import { createMessageSkeleton } from '../modules/renderer/domBuilder.js';
import effectsApi from '../modules/services/chatCoreEffects.js';
import chatDataServiceApi from '../modules/services/chatDataService/index.js';

const agent = (id, name) => Object.freeze({ id, type: 'agent', name, avatarUrl: `/${id}.png` });
const owner = agent('host', 'HostAgent');
const guestA = agent('guest-a', 'GuestAgent');
const guestB = agent('guest-b', 'CriticAgent');
const other = agent('other', 'Guest');
const topic = Object.freeze({ ownerType: 'agent', ownerId: owner.id, topicId: 'topic-1' });
const agents = Object.freeze([owner, guestA, guestB, other]);
const allow = Object.freeze([guestA.id, guestB.id]);
const effects = effectsApi.createChatCoreEffects;
const repoRoot = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const readRepo = rel => readFileSync(path.join(repoRoot, rel), 'utf8');

test('graphic guest popover entry is completely removed while guest badge and upstream files stay intact', () => {
    assert.equal(existsSync(path.join(repoRoot, 'modules/renderer/guestSessionPopover.js')), false);
    const forbidden = ['guestSessionBtn', 'guestSessionPopover', 'guestSessionPopover.js', 'guest-session-'];
    for (const rel of ['main.html', 'renderer.js', 'style.css', 'modules/renderer/mainChatDomBindings.js']) {
        const content = readRepo(rel);
        for (const token of forbidden) {
            assert.equal(content.includes(token), false, `${rel} must not contain ${token}`);
        }
    }
    const mainDom = new JSDOM(readRepo('main.html')).window.document;
    const bindings = createMainChatDomBindings(mainDom);
    assert.equal('guestSessionBtn' in bindings, false);
    assert.equal('guestSessionPopover' in bindings, false);
    assert.equal(mainDom.getElementById('guestSessionBtn'), null);
    assert.equal(mainDom.getElementById('guestSessionPopover'), null);

    assert.match(readRepo('modules/renderer/domBuilder.js'), /\.guest-speaker-badge|guest-speaker-badge/);
    assert.match(readRepo('style.css'), /#chatMessages\s+\.guest-speaker-badge/);
    assert.equal(existsSync(path.join(repoRoot, 'modules/renderer/floorProjection.js')), true);
    assert.equal(existsSync(path.join(repoRoot, 'styles/chat.css')), true);
});

test('findAgentTopic and describeGuestAgent live in chatManager and preserve metadata contract', () => {
    const item = {
        ...owner,
        config: {
            name: 'HostDisplay',
            avatarUrl: '/cfg-host.png',
            avatarCalculatedColor: 'rgb(10, 20, 30)',
            topics: [{ id: 'topic-1', allowedGuests: [guestA.id] }],
        },
    };
    assert.deepEqual(findAgentTopic(item, 'topic-1'), { id: 'topic-1', allowedGuests: [guestA.id] });
    assert.equal(findAgentTopic(item, 'missing'), undefined);
    assert.equal(findAgentTopic({ ...item, type: 'group' }, 'topic-1'), undefined);
    assert.deepEqual(findAgentTopic({ type: 'agent', id: 'host', topics: [{ id: 'topic-2' }] }, 'topic-2'), { id: 'topic-2' });
    assert.deepEqual(describeGuestAgent(item), {
        name: 'HostDisplay',
        avatarUrl: '/cfg-host.png',
        avatarColor: 'rgb(10, 20, 30)',
    });
    assert.deepEqual(describeGuestAgent(guestA), {
        name: guestA.name,
        avatarUrl: guestA.avatarUrl,
        avatarColor: undefined,
    });
});

test('multiple mentions use first position including host and ignore case duplicates', () => {
    const host = agent('h', 'Kerr'), guest = agent('g', '小克');
    const list = [host, guest];
    const full = agent('g', '猫娘小克');
    assert.deepEqual(resolveDirectGuestMentionSpeakers('@小克 @kerr @猫娘小克', host, [host, full]), ['g', 'h']);
    assert.equal(resolveDirectGuestMentionSpeakers('@小克', host, [host, full, agent('g2', '另一位小克')]), undefined);
    assert.deepEqual(resolveDirectGuestMentionSpeakers('@小克 @kerr @小克 @Kerr', host, list), ['g', 'h']);
    assert.deepEqual(resolveDirectGuestMentionSpeakers('@Kerr @小克 @kerr', host, list), ['h', 'g']);
});

test('only explicit mentions opt in, preserving first occurrence and de-duplicating', () => {
    assert.deepEqual(
        resolveGuestMentionSpeakers('@CriticAgent / @HostAgent / @GuestAgent / @CriticAgent', owner, allow, agents),
        [guestB.id, owner.id, guestA.id],
    );
    assert.deepEqual(
        resolveDirectGuestMentionSpeakers('@CriticAgent / @HostAgent / @GuestAgent / @CriticAgent', owner, agents),
        [guestB.id, owner.id, guestA.id],
    );
    assert.deepEqual(resolveGuestMentionSpeakers('@HostAgent @CriticAgent', owner, allow, agents), [owner.id, guestB.id]);
    assert.deepEqual(resolveDirectGuestMentionSpeakers('@HostAgent @CriticAgent', owner, agents), [owner.id, guestB.id]);
    for (const text of ['@HostAgent', '@GuestAgentExtra', 'person@GuestAgent', String.raw`\@CriticAgent`]) {
        assert.equal(resolveGuestMentionSpeakers(text, owner, allow, agents), undefined, `allowed:${text}`);
        assert.equal(resolveDirectGuestMentionSpeakers(text, owner, agents), undefined, `direct:${text}`);
    }
    // '@Guest' matches agent `other` (not in `allow`): blocked on allowed-only, eligible on direct invite.
    assert.equal(resolveGuestMentionSpeakers('@Guest', owner, allow, agents), undefined, 'allowed:@Guest');
    assert.deepEqual(resolveDirectGuestMentionSpeakers('@Guest', owner, agents), [other.id], 'direct:@Guest');
    const ambiguous = Object.freeze([...agents, agent('other-same-name', guestA.name)]);
    assert.equal(resolveGuestMentionSpeakers('@GuestAgent', owner, allow, ambiguous), undefined);
    assert.equal(resolveDirectGuestMentionSpeakers('@GuestAgent', owner, ambiguous), undefined);
    const noScan = { [Symbol.iterator]() { assert.fail('must not scan agents in the default host path'); } };
    assert.equal(resolveGuestMentionSpeakers('@GuestAgent', owner, [], noScan), undefined);
    assert.equal(resolveGuestMentionSpeakers('no mentions', owner, allow, noScan), undefined);
});

test('fenced, quoted fenced and multi-backtick code do not participate in speaker order', () => {
    const lines = (...parts) => parts.join('\n');
    const allIgnored = lines('```js', '@GuestAgent', '```', '> ~~~', '> @CriticAgent', '> ~~~', '``x ` @GuestAgent`` @HostAgent');
    assert.equal(resolveGuestMentionSpeakers(allIgnored, owner, allow, agents), undefined);
    assert.equal(resolveDirectGuestMentionSpeakers(allIgnored, owner, agents), undefined);

    const mixed = lines('````', '```', '@CriticAgent', '````', '@GuestAgent', '`@CriticAgent` @HostAgent', '@CriticAgent');
    assert.deepEqual(resolveGuestMentionSpeakers(mixed, owner, allow, agents), [guestA.id, owner.id, guestB.id]);
    assert.deepEqual(resolveDirectGuestMentionSpeakers(mixed, owner, agents), [guestA.id, owner.id, guestB.id]);

    const unclosed = lines('~~~', '@GuestAgent', '```', '@CriticAgent');
    assert.equal(resolveGuestMentionSpeakers(unclosed, owner, allow, agents), undefined);
    assert.equal(resolveDirectGuestMentionSpeakers(unclosed, owner, agents), undefined);
});

test('list container fences and indented code blocks do not trigger guest mentions', () => {
    const lines = (...parts) => parts.join('\n');
    const bt = '```';
    const ignored = [
        ['unordered dash fence', lines(`- ${bt}js`, '  @GuestAgent', `  ${bt}`)],
        ['unordered star fence', lines(`* ${bt}`, '  @GuestAgent', `  ${bt}`)],
        ['unordered plus tilde fence', lines('+ ~~~', '  @GuestAgent', '  ~~~')],
        ['ordered dot tilde fence', lines('1. ~~~', '   @GuestAgent', '   ~~~')],
        ['ordered paren fence', lines(`1) ${bt}js`, '   @GuestAgent', `   ${bt}`)],
        ['ordered sibling item fence', lines('1. first', '2. ~~~', '   @GuestAgent', '   ~~~')],
        ['nested list fence', lines('- outer', `  - ${bt}`, '    @GuestAgent', `    ${bt}`)],
        ['quoted list fence', lines(`> - ${bt}js`, '>   @GuestAgent', `>   ${bt}`)],
        ['quoted ordered sibling fence', lines('> 1. first', '> 2. ~~~', '>    @GuestAgent', '>    ~~~')],
        ['list containing quoted fence', lines('- > ~~~', '  > @GuestAgent', '  > ~~~')],
        ['top-level 4-space indented code', '    @CriticAgent'],
        ['top-level tab indented code', '\t@CriticAgent'],
        ['post-blank 4-space indented code', lines('intro', '', '    @CriticAgent')],
        ['post-blank tab indented code', lines('intro', '', '\t@CriticAgent')],
        ['blockquote indented code', '>     @CriticAgent'],
        ['list item 5-space indented code', '-     @CriticAgent'],
        ['list item double-tab indented code', '-\t\t@CriticAgent'],
        ['list item post-blank indented code', lines('- item', '', '      @CriticAgent')],
        ['indented code with internal blank line', lines('    @CriticAgent', '', '    @CriticAgent')],
    ];
    for (const [label, sample] of ignored) {
        assert.equal(resolveGuestMentionSpeakers(sample, owner, allow, agents), undefined, `allowed:${label}`);
        assert.equal(resolveDirectGuestMentionSpeakers(sample, owner, agents), undefined, `direct:${label}`);
    }
    const positives = [
        lines('- @GuestAgent', `- ${bt}`, '  @CriticAgent', `  ${bt}`, '  @GuestAgent', '  continued @GuestAgent'),
        lines('paragraph', '    @GuestAgent', '', '    @CriticAgent'),
        lines('- first', '      @GuestAgent', '', '      @CriticAgent'),
        lines('> hello', '    @GuestAgent', '', '    @CriticAgent'),
        lines('1. first', '2. ~~~', '@GuestAgent'),
    ];
    for (const sample of positives) {
        assert.deepEqual(resolveGuestMentionSpeakers(sample, owner, allow, agents), [guestA.id]);
        assert.deepEqual(resolveDirectGuestMentionSpeakers(sample, owner, agents), [guestA.id]);
    }
});

test('view frames project a guest author into the host conversation and render the correct badge and avatar', { timeout: 5000 }, async t => {
    const frame = { turns: [{ id: 'turn-1', topic, speaker: guestA.id, phase: 'streaming', append: [{ text: 'reply' }] }] };
    t.mock.method(globalThis, 'fetch', async (_url, req) => {
        assert.deepEqual(JSON.parse(req.body).topics, [topic]);
        return new Response(`data:${JSON.stringify(frame)}\n\n`);
    });
    const opened = [], appended = [], errors = [], seen = Promise.withResolvers();
    const client = createChatCoreClient({
        api: { chatCoreView: async () => ({ success: true, url: 'https://fixture.invalid/view', token: 'fixture' }) },
        getScope: () => ({ itemType: 'agent', itemId: owner.id, topicId: topic.topicId }),
        describe: (_scope, speaker) => speaker === guestA.id ? { name: guestA.name, avatarUrl: guestA.avatarUrl, avatarColor: 'avatar-tone' } : owner,
        stream: {
            startStreamingMessage: message => opened.push(message),
            appendStreamChunk: (...args) => appended.push(args),
            discardStreamingMessage() {},
        },
        history: {}, reportError: (...args) => errors.push(args),
    });
    t.after(() => client.dispose());
    client.onTurn(event => { if (event.type === 'data') { client.dispose(); seen.resolve(event); } });
    client.watch();
    const event = await seen.promise;
    const { context, agentId, name, avatarUrl, isGuestMessage } = opened[0];
    assert.deepEqual(errors, []);
    assert.deepEqual([agentId, name, avatarUrl, isGuestMessage], [guestA.id, guestA.name, guestA.avatarUrl, true]);
    assert.deepEqual(context, {
        agentId: owner.id, hostAgentId: owner.id, speakerAgentId: guestA.id, agentName: guestA.name,
        avatarUrl: guestA.avatarUrl, avatarColor: 'avatar-tone', topicId: topic.topicId, isGuestMessage: true, isGroupMessage: false,
    });
    assert.equal(event.context, context);
    assert.deepEqual(appended, [['turn-1', 'reply', context, 'turn-1']]);
    const dom = new JSDOM('', { url: 'https://fixture.invalid/' });
    t.after(() => dom.window.close());
    const realm = { document: dom.window.document };
    const guest = createMessageSkeleton(opened[0], {}, owner, realm);
    assert.equal(guest.senderNameDiv.textContent, guestA.name);
    assert.equal(guest.avatarImg.getAttribute('src'), guestA.avatarUrl);
    assert.equal(guest.messageItem.querySelector('.guest-speaker-badge')?.textContent, '访客');
    const home = createMessageSkeleton({ ...opened[0], agentId: owner.id, isGuestMessage: false }, {}, owner, realm);
    assert.equal(home.messageItem.querySelector('.guest-speaker-badge'), null);
});

test('regeneration forwards the guest only while admitted and does not stick after refusal', async t => {
    const dom = new JSDOM('<div id="chat"></div>');
    const menu = createMessageContextMenu();
    t.after(() => { menu.dispose(); dom.window.close(); });
    const calls = [], messages = [];
    let selected = { ...owner, config: { topics: [{ id: topic.topicId, allowedGuests: [] }] } };
    const prior = { id: 'reply-1', role: 'assistant', agentId: guestB.id, isGuestMessage: true, content: 'old reply' };
    menu.initializeContextMenu({
        chatMessagesDiv: dom.window.document.querySelector('#chat'),
        electronAPI: { chatCoreCommand: async (...args) => (calls.push(args), { success: true }) },
        currentSelectedItemRef: { get: () => selected }, currentTopicIdRef: { get: () => topic.topicId },
        currentChatHistoryRef: { get: () => [prior] }, globalSettingsRef: { get: () => ({ enableRegenerateConfirmation: false }) },
        uiHelper: { showToastNotification: (...args) => messages.push(args) },
    }, {});
    await menu.handleRegenerateResponse(prior);
    assert.deepEqual(calls, []);
    assert.match(messages.at(-1)[0], /准入名单/);
    selected = { ...selected, config: { topics: [{ id: topic.topicId, allowedGuests: [guestB.id] }] } };
    assert.deepEqual(findAgentTopic(selected, topic.topicId).allowedGuests, [guestB.id]);
    await menu.handleRegenerateResponse(prior);
    assert.deepEqual(calls, [['submit', { topic, removeFrom: prior.id, trigger: 'reply', speakers: [guestB.id], immediate: true }]]);
});

test('guest calls still record usage and trace without entering the host desktop stream', async () => {
    const emits = [], tracked = [], counts = [], chunks = [], finishes = [];
    const core = effects({
        hooks: { emit: (...args) => emits.push(args) },
        beginCall: ({ context }) => {
            tracked.push(context);
            return { chunk: chunk => chunks.push(chunk), finish: () => finishes.push(context) };
        },
        recordModelUsage: async model => counts.push(model),
    });
    const send = (id, agentId) => {
        core.accept({ turns: [{ id, topic, phase: 'streaming',
            sent: { author: { agentId }, name: agentId, body: { model: 'fixture', messages: [] } },
            append: [{ part: 0, text: 'reply' }],
        }] });
        core.accept({ turns: [{ id, phase: 'completed' }] });
    };
    send('guest-turn', guestA.id);
    send('host-turn', owner.id);
    await settle();
    assert.deepEqual(counts, ['fixture', 'fixture']);
    assert.equal(tracked[0].isGuestMessage, true);
    assert.deepEqual([tracked[0].hostAgentId, tracked[0].speakerAgentId], [owner.id, guestA.id]);
    assert.equal(tracked[1].isGuestMessage, undefined);
    assert.equal(chunks.length >= 2, true);
    assert.equal(finishes.length, 2);
    const desktop = emits.filter(([name]) => name === 'chat:stream-payload').map(([, event]) => event.messageId);
    assert.ok(desktop.length > 0);
    assert.deepEqual([...new Set(desktop)], ['host-turn']);
});

test('real vcp_chat_data_service.exe enforces allowedGuests and persists guest turn metadata', { timeout: 30000 }, async t => {
    const appData = mkdtempSync(path.join(os.tmpdir(), 'vcp-hg-smoke-'));
    const agentsRoot = path.join(appData, 'Agents');
    const userDataRoot = path.join(appData, 'UserData');
    const historyFile = path.join(userDataRoot, owner.id, 'topics', topic.topicId, 'history.json');
    const hostConfigFile = path.join(agentsRoot, owner.id, 'config.json');
    const writeJson = (file, value) => {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
    };
    const hostConfig = allowedGuests => ({
        id: owner.id, name: owner.name, model: 'host-model', streamOutput: true,
        systemPrompt: 'You are {{AgentName}}.',
        topics: [{ id: topic.topicId, name: 'Host-Guest Smoke', createdAt: 1798510000000, allowedGuests }],
    });
    const received = [];
    const mockBackend = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            received.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'guest smoke reply' } }] })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
        });
    });
    await new Promise((resolve, reject) => {
        mockBackend.listen(0, '127.0.0.1', error => error ? reject(error) : resolve());
    });
    const backendPort = mockBackend.address().port;
    const lifecycle = new chatDataServiceApi.ChatDataServiceLifecycle({
        binaryPath: process.env.VCP_TEST_CDS_BINARY,
        appDataPath: appData,
        notifyEnabled: false,
        tantivyEnabled: false,
        logger: { info() {}, warn() {}, error() {} },
    });
    t.after(async () => {
        await lifecycle.stop();
        await new Promise(resolve => mockBackend.close(resolve));
        rmSync(appData, { recursive: true, force: true });
        assert.equal(existsSync(appData), false, 'smoke sandbox must be removed');
    });

    writeJson(path.join(appData, 'settings.json'), { vcpServerUrl: `http://127.0.0.1:${backendPort}`, vcpApiKey: 'smoke-key' });
    writeJson(hostConfigFile, hostConfig([]));
    writeJson(path.join(agentsRoot, guestA.id, 'config.json'), {
        id: guestA.id, name: guestA.name, model: 'guest-a-model', streamOutput: true, systemPrompt: 'You are {{AgentName}}.',
    });
    writeJson(path.join(agentsRoot, 'unlisted', 'config.json'), {
        id: 'unlisted', name: 'UnlistedAgent', model: 'unlisted-model', streamOutput: true, systemPrompt: 'You are {{AgentName}}.',
    });
    writeJson(historyFile, []);

    const client = await lifecycle.start();
    assert.ok(client, 'vcp_chat_data_service.exe should become ready');
    await client.chatRuntime({
        userDataRoot, agentsRoot, music: { song: null }, systemAppend: {}, projectHome: {}, utcOffsets: [[0, 480]],
    });

    await assert.rejects(
        () => client.chat('submit', { topic, trigger: 'reply', speakers: ['unlisted'] }),
        error => error?.code === 'INVALID_REQUEST' && /指定的访客未获准进入当前话题/.test(error.message),
    );
    assert.equal(received.length, 0, 'rejected guest must not call backend');
    assert.deepEqual(JSON.parse(readFileSync(historyFile, 'utf8')), []);

    writeJson(hostConfigFile, hostConfig([guestA.id]));
    const submitted = await client.chat('submit', { topic, trigger: 'reply', speakers: [guestA.id] });
    assert.ok(submitted);

    const deadline = Date.now() + 10000;
    let saved = [];
    while (Date.now() < deadline) {
        saved = JSON.parse(readFileSync(historyFile, 'utf8'));
        if (saved.length > 0 && saved[0]?.isThinking === false && saved[0]?.finishReason === 'completed') break;
        await new Promise(resolve => setTimeout(resolve, 100));
    }

    assert.equal(received.length, 1);
    const reqCtx = received[0].body.vcpchatExtensions.requestContext;
    assert.equal(reqCtx.ownerType, 'agent');
    assert.equal(reqCtx.isGroupMessage, false);
    assert.equal(reqCtx.isGuestMessage, true);
    assert.equal(reqCtx.hostAgentId, owner.id);
    assert.equal(reqCtx.agentId, guestA.id);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].isGuestMessage, true);
    assert.equal(saved[0].isGroupMessage, false);
    assert.equal(saved[0].hostAgentId, owner.id);
    assert.equal(saved[0].agentId, guestA.id);
    assert.equal(saved[0].content, '[GuestAgent的发言]:\nguest smoke reply');
});
