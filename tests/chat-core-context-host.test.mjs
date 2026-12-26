// 聊天核心自己组装请求体时主进程要给的两样：推送的运行态（chatCoreRuntime）与按需取的材料（chatCoreMaterials）。
// 核心是假的（只记收到的请求）；主进程一侧能无窗口运行的都是真实代码，并与 tests/core-request/fixtures 里
// 由今天的 JS 链路录下的结果比对。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createWorkspaceIndex } from './core-request/workspace-index.mjs';
import * as emotionPrompt from '../modules/emotion/emotionPrompt.js';

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIXTURES = path.join(ROOT, 'tests', 'core-request', 'fixtures');

// canvasHandlers 一加载就要 electron；这里只走“Canvas 窗口没开”的那条路，给个空壳即可。
function hollow() {
    const fn = function () { return hollow(); };
    return new Proxy(fn, {
        get: (_target, key) => (key === 'then' || typeof key === 'symbol' ? undefined : hollow()),
        apply: () => hollow(),
        construct: () => hollow(),
    });
}
const electronFile = require.resolve(path.join(ROOT, 'node_modules/electron/index.js'));
require.cache[electronFile] = { id: electronFile, filename: electronFile, loaded: true, exports: hollow(), children: [], paths: [] };

const { createChatCoreRuntime, utcOffsets } = require('../modules/services/chatCoreRuntime.js');
const { createChatCoreMaterials, gatherAll, mainSources } = require('../modules/services/chatCoreMaterials.js');
const { createChatCoreHost } = require('../modules/services/chatCoreHost.js');
const { createPetStream } = require('../modules/deskpet/petStream.js');
const { createHostHooks } = require('../modules/hostHooks.js');

const fixture = name => JSON.parse(fs.readFileSync(path.join(FIXTURES, name, 'fixture.json'), 'utf8'));
const recorded = name => JSON.parse(fs.readFileSync(path.join(FIXTURES, name, 'recorded.materials.json'), 'utf8'));
const expectedBody = name => JSON.parse(fs.readFileSync(path.join(FIXTURES, name, 'expected.body.json'), 'utf8'));
const quiet = { warn() {}, error() {}, log() {} };
const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };
const notFound = () => Object.assign(new Error('HTTP 404'), { status: 404 });

/** 假的核心：记下收到的运行态与材料答复。 */
function fakeCore() {
    const core = {
        runtime: [],
        materials: [],
        fail: null,
        client: async () => ({
            async chatRuntime(state) { if (core.fail) throw core.fail(); core.runtime.push(structuredClone(state)); return {}; },
            async chatMaterials(answer) { if (core.fail) throw core.fail(); core.materials.push(structuredClone(answer)); return {}; },
        }),
    };
    return core;
}

// ---- 运行态 ----

test('运行态整份推送：没变不重发，变了重发，重连后再发一次', async () => {
    const core = fakeCore();
    let song = null;
    let append = [];
    const homes = { topic_a: { projectId: 'p1', name: '书', content: '首页', todos: [] } };
    const runtime = createChatCoreRuntime({
        client: core.client,
        logger: quiet,
        sources: {
            userDataRoot: 'H:\\VCPChat\\AppData\\UserData',
            agentsRoot: 'H:\\VCPChat\\AppData\\Agents',
            song: () => song,
            systemAppend: () => append,
            projectHome: async topicId => homes[topicId] ?? null,
        },
    });
    await runtime.refresh();
    assert.equal(core.runtime.length, 1);
    assert.deepEqual({ ...core.runtime[0], utcOffsets: null }, {
        userDataRoot: 'H:\\VCPChat\\AppData\\UserData', agentsRoot: 'H:\\VCPChat\\AppData\\Agents',
        music: { song: null }, systemAppend: {}, projectHome: {}, utcOffsets: null,
    });
    await runtime.refresh();
    assert.equal(core.runtime.length, 1, '没变就不发');

    song = { title: '雨', artist: '林', album: '', path: 'D:\\Music\\雨.flac' };
    append = [
        { agentId: 'agent_lin', text: '甲', unless: { source: 'a', flags: 'i' } },
        { agentId: 'agent_lin', text: '乙' },
        { agentId: 'agent_bo', text: '丙', unless: null },
    ];
    await runtime.refresh();
    assert.deepEqual(core.runtime[1].music, { song: { title: '雨', artist: '林', album: '' } }, '曲目的本机路径不发');
    assert.deepEqual(core.runtime[1].systemAppend, {
        agent_lin: [{ text: '甲', unless: { source: 'a', flags: 'i' } }, { text: '乙', unless: null }],
        agent_bo: [{ text: '丙', unless: null }],
    });

    await runtime.watchTopic('topic_a');
    await runtime.watchTopic('topic_none');
    assert.deepEqual(core.runtime.at(-1).projectHome, { topic_a: homes.topic_a });
    const before = core.runtime.length;
    homes.topic_a = { ...homes.topic_a, content: '改过的首页' };
    await runtime.refreshHomes();
    assert.equal(core.runtime.length, before + 1);
    assert.equal(core.runtime.at(-1).projectHome.topic_a.content, '改过的首页');

    await runtime.reset();
    assert.equal(core.runtime.length, before + 2, '重连后整份再发');
    assert.deepEqual(core.runtime.at(-1), core.runtime.at(-2));
});

test('核心还没有 runtime 接口（404）：只记一次，不反复重试', async () => {
    const core = fakeCore();
    const warnings = [];
    let attempts = 0;
    core.fail = () => { attempts += 1; return notFound(); };
    let song = null;
    const runtime = createChatCoreRuntime({
        client: core.client, logger: { warn: (...args) => warnings.push(args.join(' ')) },
        sources: { userDataRoot: '/data', song: () => song },
    });
    await runtime.refresh();
    song = { title: 'a', artist: 'b', album: 'c' };
    await runtime.refresh();
    await runtime.refresh();
    assert.equal(attempts, 1, '404 之后不再发');
    await runtime.reset();
    await runtime.reset();
    assert.equal(attempts, 3, '重连（可能换了新的核心）时各试一次');
    assert.equal(warnings.length, 1);
    core.fail = null;
    await runtime.reset();
    assert.equal(core.runtime.at(-1).music.song.title, 'a');
});

test('时区偏移表与本机 Date 一致', () => {
    const zones = { 'Asia/Shanghai': 480, 'America/New_York': null, 'Australia/Lord_Howe': null, UTC: 0 };
    const original = process.env.TZ;
    try {
        for (const [zone, fixed] of Object.entries(zones)) {
            process.env.TZ = zone;
            const until = Date.UTC(2028, 0, 1);
            const table = utcOffsets(until);
            const lookup = time => (table.findLast(([since]) => since <= time) ?? table[0])[1];
            assert.deepEqual(table[0], [0, 0 - new Date(0).getTimezoneOffset()]);
            for (let i = 1; i < table.length; i++) {
                assert.ok(table[i][0] > table[i - 1][0] && table[i][1] !== table[i - 1][1], `${zone} 第 ${i} 项`);
                // 变化正好发生在这一毫秒。
                assert.equal(0 - new Date(table[i][0] - 1).getTimezoneOffset(), table[i - 1][1]);
                assert.equal(0 - new Date(table[i][0]).getTimezoneOffset(), table[i][1]);
            }
            // 每 5 小时 17 分取一个点，全部与 Date 相同。
            for (let time = 0; time < until; time += 19_020_000) {
                assert.equal(lookup(time), 0 - new Date(time).getTimezoneOffset(), `${zone} ${new Date(time).toISOString()}`);
            }
            if (fixed !== null) assert.equal(lookup(Date.UTC(2026, 5, 1)), fixed);
            if (zone === 'America/New_York') assert.ok(table.length > 100, '每年两次变化');
        }
    } finally {
        if (original === undefined) delete process.env.TZ; else process.env.TZ = original;
    }
});

// 文档约定的判断方式：系统提示词（第一条是 system 且正文是字符串，否则为空串）匹配 unless 就不加这一段，其余用换行连起来。
function evaluateAppend(parts, systemPrompt) {
    return parts
        .filter(({ unless }) => !(unless && new RegExp(unless.source, unless.flags).test(systemPrompt)))
        .map(part => part.text).join('\n');
}

test('桌宠要追加的系统提示写成数据后，按约定判断得到的文字与录下的相同', async () => {
    for (const name of ['desk-pet', 'desk-pet-partial', 'desk-pet-no-system']) {
        const { runtime, request } = fixture(name);
        const stream = createPetStream({ pets: new Map(Object.entries(runtime.deskPet)), emotionPrompt });
        const hooks = createHostHooks({ logger: quiet });
        hooks.on('chat:system-append', stream.systemAppend);
        const core = fakeCore();
        const pushed = createChatCoreRuntime({
            client: core.client, logger: quiet,
            sources: { userDataRoot: runtime.userDataRoot, systemAppend: () => hooks.collect('chat:system-append') },
        });
        await pushed.refresh();
        const parts = core.runtime[0].systemAppend[request.topic.ownerId];
        assert.ok(parts.length >= 2, name);
        for (const part of parts) assert.deepEqual(Object.keys(part.unless), ['source', 'flags']);

        // 挂钩看到的系统提示词：请求体里的系统消息去掉追加的那段（音乐段落是之后才加的，这几份夹具里都在末尾之外）。
        const { systemAppend } = recorded(name);
        const system = expectedBody(name).messages.find(message => message.role === 'system')?.content ?? '';
        const at = system.indexOf(systemAppend);
        assert.ok(at >= 0, `${name}：请求体里找不到追加的那段`);
        const before = at >= 2 ? system.slice(0, at - 2) : '';
        assert.equal(evaluateAppend(parts, before), systemAppend, name);
        // 旧挂钩（其余入口还在用）与数据是同一个来源。
        assert.equal(stream.getSystemPromptAppend(request.topic.ownerId, before), systemAppend, name);
    }
});

test('桌宠的三段各自的 unless 生效', () => {
    const pet = { ready: true, backendKind: 'live2d', outfit: 'a', capabilitiesOutfit: 'a', capabilities: fixture('desk-pet').runtime.deskPet.agent_lin.capabilities };
    const stream = createPetStream({ pets: new Map([['agent_lin', pet]]), emotionPrompt });
    const parts = stream.systemAppend();
    assert.equal(parts.length, 3);
    assert.ok(parts.every(part => part.agentId === 'agent_lin'));
    const kept = prompt => parts.map(({ unless }) => !new RegExp(unless.source, unless.flags).test(prompt));
    assert.deepEqual(kept(''), [true, true, true]);
    assert.deepEqual(kept('用 <!-- EMO： happy 1 --> 标记'), [false, true, true]);
    assert.deepEqual(kept('例如 <!--emo:happy/nod 0.8-->'), [false, false, true]);
    assert.deepEqual(kept('【桌宠动作】已说明'), [true, false, true]);
    assert.deepEqual(kept('<!--emo:happy/nodding 1-->'), [false, true, true], '动作名要完整');
    assert.deepEqual(kept('【模型能力】'), [true, true, false]);
    for (const prompt of ['', '<!--emo:x-->', '【桌宠动作】', '【模型能力】 <!-- emo : a/bow -->']) {
        assert.equal(stream.getSystemPromptAppend('agent_lin', prompt), evaluateAppend(parts, prompt));
    }
    assert.deepEqual(createPetStream({ pets: new Map([['agent_lin', pet]]), emotionPrompt: null }).systemAppend(), []);
});

// ---- 材料 ----

test('净化：真实的 jsdom + turndown，与夹具里录下的 Markdown 相同', async () => {
    let checked = 0;
    for (const name of ['sanitizer-on', 'sanitizer-default-depth', 'checkpoint-sanitized']) {
        const { sanitized } = recorded(name);
        const needs = sanitized.map(({ text, keepThoughtChains }) => ({ kind: 'sanitize', text, keepThoughtChains }));
        const answers = await gatherAll({ topic: fixture(name).request.topic, id: 'reply_1', needs }, { logger: quiet });
        assert.deepEqual(answers, sanitized.map(({ markdown }) => ({ markdown })), name);
        checked += needs.length;
    }
    assert.equal(checked, 6);
});

test('工作区占位符：真实的解析与排版（目录树来自夹具），与录下的展开结果相同', async () => {
    const name = 'workspace-placeholder';
    const { runtime, request } = fixture(name);
    const appData = path.join(FIXTURES, name, 'app-data');
    const settings = JSON.parse(fs.readFileSync(path.join(appData, 'settings.json'), 'utf8'));
    const index = createWorkspaceIndex(runtime.workspaces);
    const { normalizePromptSettings, expandWorkspacePlaceholders } = require('../modules/services/workspacePromptPlaceholders.js');
    const active = () => (index.list().some(ws => ws.id === settings.activeWorkspaceId && ws.enabled) ? settings.activeWorkspaceId : null);
    const promptSettings = normalizePromptSettings(settings.workspacePromptSettings);
    // 会话配置走真实的 conversationContext；规则仓库与工作区无关，给空的。
    const conversationContext = require('../modules/services/conversationContext.js');
    conversationContext.initialize({
        load: async owner => JSON.parse(fs.readFileSync(path.join(appData, 'Agents', owner.id, 'config.json'), 'utf8')),
        workspace: () => ({ workspaces: index.list(), activeWorkspaceId: active(), promptSettings: { ...promptSettings } }),
        rules: async () => ({ rules: [] }),
    });
    const sources = {
        ...mainSources(),
        // workspaceHandlers.expandPlaceholders 的原样写法，只是索引来自夹具。
        workspace: (text, snapshot) => expandWorkspacePlaceholders(text, {
            index, activeWorkspaceId: snapshot ? snapshot.activeWorkspaceId : active(), settings: snapshot?.promptSettings || promptSettings,
        }),
    };
    const { workspace } = recorded(name);
    assert.equal(workspace.length, 1);
    const needs = workspace.map(({ text }) => ({ kind: 'workspace', text }));
    const answers = await gatherAll({ topic: request.topic, id: 'reply_1', needs }, { sources, logger: quiet });
    assert.deepEqual(answers, workspace.map(({ expanded }) => ({ expanded })));

    // 展开出错保留原文；会话配置读不出来则整次失败（今天窗口一侧也是组装失败）。
    const broken = { ...sources, workspace: () => { throw new Error('索引坏了'); } };
    assert.deepEqual(await gatherAll({ topic: request.topic, id: 'r', needs }, { sources: broken, logger: quiet }), [{ expanded: workspace[0].text }]);
    await assert.rejects(gatherAll({ topic: { ownerId: 'no_such_agent', topicId: 't' }, id: 'r', needs }, { sources, logger: quiet }));
});

test('Canvas 窗口没开：真实代码的答复与 canvas-closed 的替身相同', async () => {
    assert.equal(fixture('canvas-closed').runtime.canvas, undefined, '夹具没给 Canvas，重放器按没开处理');
    const answers = await gatherAll({ topic: fixture('canvas-closed').request.topic, id: 'r', needs: [{ kind: 'canvas' }] }, { logger: quiet });
    assert.deepEqual(answers, [{ canvas: { error: 'Canvas window is not open.' } }]);
    const failing = { ...mainSources(), canvas: async () => { throw new Error('读不到'); } };
    assert.deepEqual(await gatherAll({ id: 'r', needs: [{ kind: 'canvas' }] }, { sources: failing, logger: quiet }), [{ canvas: { error: '读不到' } }]);
});

test('附件帧与实时引用：真实的 sharp 与文件读取', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-core-materials-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const sharp = require('sharp');
    const image = path.join(dir, '图 片.png');
    await sharp({ create: { width: 1600, height: 400, channels: 3, background: { r: 200, g: 40, b: 40 } } }).png().toFile(image);
    const audio = path.join(dir, 'a.mp3');
    fs.writeFileSync(audio, Buffer.from([1, 2, 3, 4]));
    const note = path.join(dir, '书单.md');
    fs.writeFileSync(note, '# 书单\n- 海边的图书馆');
    const live = { name: '书单.md', type: 'text/markdown', sourcePath: note, isLiveReference: true };
    const gone = { ...live, sourcePath: path.join(dir, '没有.md') };

    const source = `file://${image}`;
    const answers = await gatherAll({ id: 'r', needs: [
        { kind: 'attachmentFrames', source },
        { kind: 'attachmentFrames', source: `file://${audio}` },
        { kind: 'attachmentFrames', source: `file://${path.join(dir, 'missing.png')}` },
        { kind: 'liveReference', key: note, attachment: live },
        { kind: 'liveReference', key: gone.sourcePath, attachment: gone },
    ] }, { logger: quiet });

    // 与窗口今天拿到的是同一个函数的结果。
    const direct = await require('../modules/services/attachmentFrames.js').readFileAsBase64Frames(source);
    assert.equal(direct.success, true);
    assert.deepEqual(answers[0], { frames: direct.base64Frames });
    const meta = await sharp(Buffer.from(answers[0].frames[0], 'base64')).metadata();
    assert.deepEqual([meta.format, meta.width, meta.height], ['jpeg', 800, 200]);
    assert.deepEqual(answers[1], { frames: [Buffer.from([1, 2, 3, 4]).toString('base64')] }, '音频原样');
    assert.deepEqual(answers[2], { frames: null }, '读不到的附件跳过');
    assert.deepEqual(answers[3], { snapshot: { status: 'live', text: '# 书单\n- 海边的图书馆', resolvedPath: note } });
    assert.deepEqual(answers[4], { snapshot: { status: 'missing', text: null, resolvedPath: gone.sourcePath } });
    // 夹具 document-attachment 里“找不到”的替身与真实答复形状相同。
    const stand = Object.values(fixture('document-attachment').runtime.liveReferences).find(item => item.status === 'missing');
    assert.deepEqual(Object.keys(answers[4].snapshot), Object.keys(stand));
});

test('materials 请求：答复与 needs 一一对应并带回 ask；正在算的不重复算；失败说明原因', async () => {
    const core = fakeCore();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let sanitized = 0;
    const sources = {
        ...mainSources(),
        sanitize: (text, keep) => { sanitized += 1; return `${text}|${keep}`; },
        canvas: async () => { await gate; return { content: 'c', path: 'p', errors: '' }; },
    };
    const materials = createChatCoreMaterials({ client: core.client, sources, logger: quiet });
    const topic = { ownerId: 'agent_lin', topicId: 'topic_a' };
    const request = { topic, id: 'reply_1', ask: 'ask_1', needs: [
        { kind: 'sanitize', text: '<b>x</b>', keepThoughtChains: false },
        { kind: 'canvas' },
        { kind: 'sanitize', text: '<i>y</i>', keepThoughtChains: true },
    ] };
    materials.accept({ materials: [request] });
    await settle();
    materials.accept({ reset: true, materials: [request] }); // 重连后核心再问一遍
    release();
    await settle();
    assert.equal(sanitized, 2);
    assert.deepEqual(core.materials, [{ topic, id: 'reply_1', ask: 'ask_1', materials: [
        { markdown: '<b>x</b>|false' }, { canvas: { content: 'c', path: 'p', errors: '' } }, { markdown: '<i>y</i>|true' },
    ] }]);
    // 已经交付的那一次问，重连后补给的旧帧不再算。
    materials.accept({ reset: true, materials: [request] });
    await settle();
    assert.equal(sanitized, 2);

    materials.accept({ materials: [{ topic, id: 'reply_2', ask: 'ask_2', needs: [{ kind: 'unknown' }] }] });
    await settle();
    assert.deepEqual(core.materials[1], { topic, id: 'reply_2', ask: 'ask_2', error: '不认识的材料：unknown' });
    materials.accept({ turns: [{ id: 'x' }] });
    await settle();
    assert.equal(core.materials.length, 2);
});

test('工作区占位符按话题的归属取会话：群话题按群，单聊按助手', async () => {
    const core = fakeCore();
    const owners = [];
    const sources = {
        ...mainSources(),
        conversation: async owner => { owners.push(owner); return { workspaces: [] }; },
        workspace: async text => `${text}!`,
    };
    const materials = createChatCoreMaterials({ client: core.client, sources, logger: quiet });
    const needs = [{ kind: 'workspace', text: '{{VCPChatWorkSpace}}' }];
    materials.accept({ materials: [
        { topic: { ownerType: 'group', ownerId: 'group_reading', topicId: 't1' }, id: 'reply_g', ask: 'ask_g', needs },
        { topic: { ownerType: 'agent', ownerId: 'agent_lin', topicId: 't2' }, id: 'reply_a', ask: 'ask_a', needs },
    ] });
    await settle();
    assert.deepEqual(owners.sort((a, b) => a.type.localeCompare(b.type)), [{ type: 'agent', id: 'agent_lin' }, { type: 'group', id: 'group_reading' }]);
    assert.equal(core.materials.length, 2);
    assert.ok(core.materials.every(answer => answer.materials[0].expanded === '{{VCPChatWorkSpace}}!'));
});

test('同一条回复的第二次问在第一次的答复还没返回时就到了：照样答复', async () => {
    const topic = { ownerId: 'agent_lin', topicId: 'topic_a' };
    const posted = [];
    let materials;
    const client = async () => ({
        async chatMaterials(answer) {
            posted.push(structuredClone(answer));
            if (posted.length === 1) {
                // 核心收下答复、走下一步、在事件流上发出下一次问，然后才写这次 POST 的响应。
                materials.accept({ materials: [{ topic, id: 'reply_1', ask: 'ask_2', needs: [{ kind: 'canvas' }] }] });
                await settle();
            }
            return {};
        },
    });
    const sources = { ...mainSources(), sanitize: text => `${text}!`, canvas: async () => ({ content: 'c' }) };
    materials = createChatCoreMaterials({ client, sources, logger: quiet });
    materials.accept({ materials: [{ topic, id: 'reply_1', ask: 'ask_1', needs: [{ kind: 'sanitize', text: 'p' }] }] });
    await settle();
    await settle();
    assert.deepEqual(posted, [
        { topic, id: 'reply_1', ask: 'ask_1', materials: [{ markdown: 'p!' }] },
        { topic, id: 'reply_1', ask: 'ask_2', materials: [{ canvas: { content: 'c' } }] },
    ]);
    // 交付失败的不算答复过：重连后核心再给同一次问，重新取材交付。
    let failed = true;
    const flaky = async () => ({ async chatMaterials(answer) { if (failed) throw new Error('断了'); posted.push(answer); return {}; } });
    const again = createChatCoreMaterials({ client: flaky, sources, logger: quiet });
    const request = { topic, id: 'reply_2', ask: 'ask_3', needs: [{ kind: 'sanitize', text: 'q' }] };
    await again.answer(request);
    failed = false;
    await again.answer(request);
    assert.deepEqual(posted.at(-1), { topic, id: 'reply_2', ask: 'ask_3', materials: [{ markdown: 'q!' }] });
});

test('核心还没有 materials 接口（404）：只记一次', async () => {
    const core = fakeCore();
    const warnings = [];
    core.fail = notFound;
    const materials = createChatCoreMaterials({ client: core.client, logger: { warn: (...args) => warnings.push(args.join(' ')) } });
    await materials.answer({ topic: {}, id: 'a', ask: 'ask_a', needs: [] });
    await materials.answer({ topic: {}, id: 'b', ask: 'ask_b', needs: [] });
    assert.equal(warnings.length, 1);
});

// ---- 接进主进程的那一端 ----

test('chatCoreHost：重连后推运行态，提交前推话题首页，materials 帧不经窗口直接答复', async t => {
    const posts = [];
    const frames = [];
    let wake = () => {};
    const client = {
        async chat(name, body) { posts.push([name, structuredClone(body)]); return {}; },
        chatRuntime(state) { return this.chat('runtime', state); },
        chatMaterials(answer) { return this.chat('materials', answer); },
        async *chatHostFrames({ signal }) {
            signal.addEventListener('abort', () => { frames.push(null); wake(); });
            for (;;) {
                while (!frames.length) await new Promise(resolve => { wake = resolve; });
                const frame = frames.shift();
                if (!frame) return;
                yield frame;
            }
        },
    };
    const push = frame => { frames.push(frame); wake(); };
    const toWindow = [];
    let song = null;
    const host = createChatCoreHost({
        ipcMain: { handle() {} },
        getService: () => ({ client, lifecycle: { handshake: {}, start: async () => true } }),
        getWindow: () => ({ webContents: { isDestroyed: () => false, send: (...args) => toWindow.push(args) } }),
        hooks: createHostHooks({ logger: quiet }),
        runtimeSources: {
            userDataRoot: '/data',
            song: () => song,
            projectHome: async topicId => (topicId === 'topic_a' ? { projectId: 'p', name: '', content: '首页', todos: [] } : null),
        },
        materialSources: { ...mainSources(), sanitize: text => `md:${text}` },
        logger: quiet,
    });
    t.after(() => host.stop());

    push({ reset: true });
    await settle();
    assert.deepEqual(posts.map(([name]) => name), ['runtime']);
    assert.equal(posts[0][1].userDataRoot, '/data');

    song = { title: 't', artist: 'a', album: 'b' };
    await host.runtime.refresh();
    assert.deepEqual(posts[1][1].music, { song });

    const topic = { ownerId: 'agent_lin', topicId: 'topic_a' };
    await host.command('submit', { topic, message: { id: 'm1' } });
    assert.deepEqual(posts.slice(2).map(([name]) => name), ['runtime', 'submit'], '首页先到，再提交');
    assert.deepEqual(Object.keys(posts[2][1].projectHome), ['topic_a']);
    await host.command('stop', { topic });
    assert.equal(posts.length, 5, 'stop 不触发推送');

    push({ materials: [{ topic, id: 'reply_1', ask: 'ask_1', needs: [{ kind: 'sanitize', text: '<p>a</p>', keepThoughtChains: false }] }] });
    await settle();
    assert.deepEqual(posts.at(-1), ['materials', { topic, id: 'reply_1', ask: 'ask_1', materials: [{ markdown: 'md:<p>a</p>' }] }]);
    assert.deepEqual(toWindow, [], '不经过窗口');

    push({ reset: true });
    await settle();
    assert.equal(posts.at(-1)[0], 'runtime', '重连后整份再发');
    assert.equal(posts.at(-1)[1].music.song.title, 't');
});
