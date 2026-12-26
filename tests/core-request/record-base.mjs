// 对照录制器：在一份旧 JS 链路的检出（请求体移入核心之前，如 17d54fc1）上无窗口地跑一遍某个入口的真实组装，
// 录下它发给上游的请求体字节，供 Rust 核心逐字节比对。
//
// 用法（<旧检出> 是那次提交的工作树，带 node_modules）：
//   node tests/core-request/record-base.mjs <旧检出> <夹具目录>            打印请求体
//   node tests/core-request/record-base.mjs <旧检出> <夹具目录> --write    写入 expected.body.json、expected.meta.json、recorded.materials.json
//   node tests/core-request/record-base.mjs <旧检出> <夹具目录> --check    与已有的期望逐字节比对，不一致时退出码为 1
//
// 窗口一侧用旧检出里真实的 chatContextPipeline / singleChatRequestOrchestrator / chatManager.createRequestTextOptions，
// 主进程一侧用真实的 chatHandlers.sendToVCP；IPC、运行态（fixture.json 的 runtime）和网络是替身。
// 各入口自己拼参数的那几行（见 SURFACES）照旧文件抄录，出处写在旁边。
// 一个进程只能录一份夹具：时区、模块单例（规则缓存、挂钩、IPC 注册）都是进程级的。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const [rootArg, dirArg, mode] = process.argv.slice(2);
if (!rootArg || !dirArg) {
    console.error('用法：node tests/core-request/record-base.mjs <旧检出> <夹具目录> [--write|--check|--logs]');
    process.exit(2);
}
const ROOT = path.resolve(rootArg);
const fixtureDir = path.resolve(dirArg);
const require = createRequire(path.join(ROOT, 'main.js'));
const fromRoot = (...parts) => path.join(ROOT, ...parts);
const importRoot = (...parts) => import(pathToFileURL(fromRoot(...parts)).href);

function stubModule(file, exports) {
    const filename = require.resolve(file);
    require.cache[filename] = { id: filename, filename, loaded: true, exports, children: [], paths: [] };
}

// 任何没用到的 Electron 接口都给一个空实现，加载主进程模块时不会因为缺接口中断。
function hollow() {
    const fn = function () { return hollow(); };
    return new Proxy(fn, {
        get: (_target, key) => (key === 'then' || typeof key === 'symbol' ? undefined : hollow()),
        apply: () => hollow(),
        construct: () => hollow(),
    });
}

function createElectron(handlers) {
    const ipcMain = {
        handle: (name, fn) => { handlers.set(name, fn); },
        on() {}, once() {}, off() {}, removeHandler() {}, removeListener() {},
    };
    return new Proxy({ ipcMain }, { get: (target, key) => (key in target ? target[key] : hollow()) });
}

// 工作区索引是运行态（对真实目录的扫描结果）。这里只给出已扫好的目录树，占位符的解析与排版仍走真实代码。
function createWorkspaceIndex(workspaces = []) {
    const states = workspaces.map(item => ({ config: { id: item.id, alias: item.alias, path: item.path }, item }));
    const enabled = () => states.filter(state => state.item.enabled !== false);
    return {
        list: () => workspaces.map(({ id, alias, path: dir, enabled: on, status }) =>
            ({ id, alias, path: dir, enabled: on !== false, status: status || 'ready' })),
        getEnabled: enabled,
        findByName: name => enabled().find(state => state.config.alias === name) || null,
        renderTree: async id => {
            const state = enabled().find(entry => entry.config.id === id);
            return state ? { alias: state.item.alias, path: state.item.path, status: 'ready', ...state.item.tree } : null;
        },
    };
}

const DEFAULT_CONTINUE = '[系统提示:] 请继续。若当前已无值得继续推进的任务或话题，请输出 [[Flowlock::Stop]] 关闭心流锁心跳。';

// 各入口交给组装管线的参数。`ctx`：{ api, settings, agentConfig, history, fixture, messageId, agentId, topicId, modules }。
const SURFACES = {
    // 主窗口发送：modules/chatManager.js 的 sendToAgent（createRequestTextOptions + buildRequest + sendToVCP）。
    async main({ api, settings, agentConfig, history, fixture, messageId, agentId, topicId, modules }) {
        const current = fixture.request.answers ?? undefined;
        const request = await modules.orchestrator.buildRequest({
            settings, agentConfig, history, messageId,
            context: { agentId, topicId, isGroupMessage: false },
            currentUserMessageId: current,
            ...(fixture.request.prompt ? { temporaryPrompt: fixture.request.prompt } : {}),
            ...modules.chatManager.createRequestTextOptions(agentConfig, history, current),
            buildMessageContent: modules.pipeline.buildDefaultMessageContent,
        });
        return modules.orchestrator.sendPrepared(request, settings);
    },
    // 语音窗口：Voicechatmodules/voicechat.js 的 performSendMessage。
    async voice({ settings, agentConfig, history, fixture, messageId, agentId, topicId, modules }) {
        return modules.orchestrator.send({
            settings, agentConfig, history, messageId,
            context: { agentId, topicId },
            currentUserMessageId: fixture.request.answers,
            systemPromptAppend: fixture.request.options?.systemPromptAppend,
            modelConfigOverrides: { stream: true },
        });
    },
    // 划词助手窗口：rust_assistant_engine/ui/assistant.js 的 sendMessage。
    async assistant({ settings, agentConfig, history, fixture, messageId, agentId, topicId, modules }) {
        return modules.orchestrator.send({
            settings, agentConfig, history, messageId,
            context: { agentId, topicId },
            currentUserMessageId: fixture.request.answers,
            modelConfigOverrides: { stream: true },
        });
    },
    // 续写：modules/event-listeners.js 的 handleContinueWritingOwned；心流锁心跳（Flowlockmodules/flowlock-integration.js
    // 的 continueWritingForContextOwned）拼的参数相同。`fixture.surfaceInput.additionalPrompt` 是输入框里的话。
    async continue({ api, settings, agentConfig, history, fixture, messageId, agentId, topicId, modules }) {
        const additionalPrompt = fixture.surfaceInput?.additionalPrompt || '';
        const lastAiMessage = [...history].reverse().find(msg => msg.role === 'assistant' && !msg.isThinking);
        const temporaryPrompt = !lastAiMessage ? additionalPrompt || ''
            : additionalPrompt || settings.continueWritingPrompt || DEFAULT_CONTINUE;
        // 窗口今天仍在自己一侧算这句话再交给核心；夹具里的 request.prompt 必须与旧入口算出的相同。
        if ((fixture.request.prompt || '') !== temporaryPrompt) {
            throw new Error(`夹具的 request.prompt 与旧续写入口算出的提示词不同：${JSON.stringify(temporaryPrompt)}`);
        }
        const { messagesForVCP, hostedNativeFc } = await modules.pipeline.assembleRequestMessages({
            electronAPI: api, agentConfig, history,
            context: { agentId, topicId },
            temporaryPrompt,
        });
        const modelConfigForVCP = {
            model: agentConfig?.model || 'gemini-pro',
            temperature: agentConfig?.temperature !== undefined ? parseFloat(agentConfig.temperature) : 0.7,
            ...(agentConfig?.maxOutputTokens && { max_tokens: parseInt(agentConfig.maxOutputTokens) }),
            ...(agentConfig?.contextTokenLimit && { contextTokenLimit: parseInt(agentConfig.contextTokenLimit) }),
            stream: agentConfig?.streamOutput !== false,
        };
        const context = { agentId, agentName: agentConfig.name || agentId, topicId, isGroupMessage: false };
        return api.sendToVCP(settings.vcpServerUrl, settings.vcpApiKey, messagesForVCP, modelConfigForVCP, messageId, false,
            hostedNativeFc ? { ...context, hostedNativeFc } : context);
    },
};

async function record() {
    const fixture = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'fixture.json'), 'utf8'));
    const runtime = fixture.runtime || {};
    const surface = SURFACES[fixture.surface || 'main'];
    if (!surface) throw new Error(`不认识的入口：${fixture.surface}`);
    // 话题创建时间按本地时区写进系统提示词，夹具必须钉住时区。
    process.env.TZ = fixture.tz || 'Asia/Shanghai';

    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-core-request-'));
    const APP_DATA = path.join(work, 'AppData');
    fs.cpSync(path.join(fixtureDir, 'app-data'), APP_DATA, { recursive: true });
    const AGENT_DIR = path.join(APP_DATA, 'Agents');
    const USER_DATA_DIR = path.join(APP_DATA, 'UserData');
    fs.mkdirSync(USER_DATA_DIR, { recursive: true });

    const logs = [];
    const original = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };
    for (const level of Object.keys(original)) {
        console[level] = (...args) => { logs.push([level, args.map(arg => (typeof arg === 'string' ? arg : arg?.message || '')).join(' ')]); };
    }
    try {
        const handlers = new Map();
        stubModule(fromRoot('node_modules/electron/index.js'), createElectron(handlers));
        // 真实模块会改检出里的 AppData/model_usage_stats.json。
        stubModule(fromRoot('modules/modelUsageTracker.js'), { recordModelUsage: async () => {} });
        if (runtime.projectHome) {
            stubModule(fromRoot('VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService.js'), {
                topicHome: async topicId => runtime.projectHome[topicId] ?? null,
            });
        }

        // ---- 主进程一侧：真实模块，数据目录指向夹具的副本 ----
        const AgentConfigManager = require(fromRoot('modules/utils/agentConfigManager.js'));
        const agentConfigManager = new AgentConfigManager(AGENT_DIR);
        const { HistoryMutationQueue } = require(fromRoot('modules/services/historyMutationQueue.js'));
        const historyMutationQueue = new HistoryMutationQueue({ userDataDir: USER_DATA_DIR });
        const agentHandlers = require(fromRoot('modules/ipc/agentHandlers.js'));
        agentHandlers.initialize({ AGENT_DIR, USER_DATA_DIR, agentConfigManager });

        const workspaceIndex = createWorkspaceIndex(runtime.workspaces);
        const { normalizePromptSettings, expandWorkspacePlaceholders } = require(fromRoot('modules/services/workspacePromptPlaceholders.js'));
        const settingsFile = path.join(APP_DATA, 'settings.json');
        const settings = fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : {};
        const activeWorkspaceId = () => {
            const id = typeof settings.activeWorkspaceId === 'string' ? settings.activeWorkspaceId : null;
            return id && workspaceIndex.list().some(ws => ws.id === id && ws.enabled) ? id : null;
        };
        const promptSettings = normalizePromptSettings(settings.workspacePromptSettings);

        const tavernHandlers = require(fromRoot('modules/ipc/tavernHandlers.js'));
        require(fromRoot('modules/services/conversationContext.js')).initialize({
            load: owner => agentConfigManager.readAgentConfig(owner.id),
            update: () => { throw new Error('夹具不写配置'); },
            workspace: () => ({ workspaces: workspaceIndex.list(), activeWorkspaceId: activeWorkspaceId(), promptSettings: { ...promptSettings } }),
            rules: () => tavernHandlers.readStore(),
        });
        tavernHandlers.initialize({ APP_DATA_ROOT_IN_PROJECT: APP_DATA });

        // 顺手记下“只有 Electron 一侧能给出”的材料：Rust 核心的测试拿它们当作主进程的答复。
        const materials = { systemAppend: null, sanitized: [], workspace: [] };
        const sanitizer = require(fromRoot('modules/contextSanitizer.js'));
        const sanitize = sanitizer.sanitizeContent.bind(sanitizer);
        sanitizer.sanitizeContent = (content, keepThoughtChains = false) => {
            const markdown = sanitize(content, keepThoughtChains);
            if (typeof content === 'string' && content.trim() && !sanitizer.containsRawVcpBlocks(content) && sanitizer.containsHTML(content)) {
                materials.sanitized.push({ text: content, keepThoughtChains, markdown });
            }
            return markdown;
        };

        const { hostHooks } = require(fromRoot('modules/hostHooks.js'));
        const systemOf = messages => (messages[0]?.role === 'system' && typeof messages[0].content === 'string' ? messages[0].content : null);
        let systemBeforeHooks = null;
        hostHooks.on('chat:request-messages', messages => { systemBeforeHooks = systemOf(messages); });
        if (runtime.deskPet) {
            // 桌宠开着时追加的系统提示：真实的 petStream，桌宠窗口状态来自夹具。
            const emotionPrompt = await importRoot('modules/emotion/emotionPrompt.js');
            const { createPetStream } = require(fromRoot('modules/deskpet/petStream.js'));
            const stream = createPetStream({ pets: new Map(Object.entries(runtime.deskPet)), emotionPrompt });
            hostHooks.on('chat:request-messages', (messages, context) => stream.appendProtocolToMessages(messages, context?.agentId));
        }
        hostHooks.on('chat:request-messages', messages => {
            const after = systemOf(messages);
            if (after !== systemBeforeHooks) {
                materials.systemAppend = systemBeforeHooks === null ? after : after.slice(systemBeforeHooks.length + 2);
            }
        });

        // 网络：请求体到这里就录到了，不再往下走。
        let captured = null;
        const realFetch = globalThis.fetch;
        globalThis.fetch = async (url, init = {}) => {
            if (typeof init.body !== 'string' || !/\/v1\/chat(?:vcp)?\/completions$/.test(String(url))) {
                throw new Error(`录制时不联网：${url}`);
            }
            captured = { url: String(url), body: init.body, authorization: init.headers?.Authorization };
            throw new Error('录制完成');
        };

        const sender = { id: 1, isDestroyed: () => false, send() {}, on() {}, once() {}, off() {}, removeListener() {} };
        // 主窗口另有其人：不走只为主窗口准备的流管理分支，它不改请求体。
        const mainWindow = { webContents: { id: 0, isDestroyed: () => false, send() {} }, isDestroyed: () => false };
        const chatHandlers = require(fromRoot('modules/ipc/chatHandlers.js'));
        chatHandlers.initialize(mainWindow, {
            AGENT_DIR, USER_DATA_DIR, APP_DATA_ROOT_IN_PROJECT: APP_DATA,
            agentConfigManager, historyMutationQueue,
            getMusicState: () => ({ musicWindow: null, currentSongInfo: runtime.music?.currentSongInfo ?? null }),
        });

        // ---- IPC：参数与返回值都按结构化克隆过一遍，和真实的进程边界一致 ----
        const invoke = async (channel, ...args) => {
            const handler = handlers.get(channel);
            if (!handler) throw new Error(`没有登记 IPC：${channel}`);
            return structuredClone(await handler({ sender }, ...structuredClone(args)));
        };
        const userDataRoot = runtime.userDataRoot || 'H:\\VCPChat\\AppData\\UserData';
        const joinPath = userDataRoot.includes('\\') ? path.win32.join : path.posix.join;
        const api = {
            async getAgentConfig(agentId) {
                const config = await invoke('get-agent-config', agentId);
                // 主进程写进配置的是本机数据目录；夹具用固定的虚拟路径，输出才与机器无关。
                if (config && !config.error) config.agentDataPath = joinPath(userDataRoot, agentId);
                return config;
            },
            getChatHistory: (agentId, topicId) => invoke('get-chat-history', agentId, topicId),
            resolveConversationContext: owner => invoke('conversation:resolve-context', owner),
            tavernGetRules: () => invoke('tavern:get-rules'),
            getAgentPortraits: agentId => invoke('get-agent-portraits', agentId),
            expandWorkspacePlaceholders: async (text, snapshot = null) => {
                if (typeof text !== 'string') return { success: false, error: '文本必须是字符串。' };
                const expanded = await expandWorkspacePlaceholders(text, {
                    index: workspaceIndex,
                    activeWorkspaceId: snapshot ? snapshot.activeWorkspaceId : activeWorkspaceId(),
                    settings: snapshot?.promptSettings || promptSettings,
                });
                materials.workspace.push({ text, expanded });
                return { success: true, text: expanded };
            },
            // 以下三项读的是运行态或要重新编码的文件，由夹具给出结果。
            readLiveReference: async data => structuredClone(
                runtime.liveReferences?.[data.sourcePath || data.internalPath || data.src] ?? { status: 'missing', text: null, resolvedPath: null }),
            getFileAsBase64: async source => structuredClone(
                runtime.attachmentFrames?.[String(source).replaceAll('\\', '/').split('/').pop()] ?? { success: false, error: 'File not found' }),
            getLatestCanvasContent: async () => structuredClone(runtime.canvas ?? { error: 'Canvas window is not open.' }),
            sendToVCP: (...args) => invoke('send-to-vcp', ...args),
        };

        // ---- 窗口一侧：真实的 ESM 模块，全局只补它们在加载和这条路上要用到的 ----
        globalThis.window = globalThis;
        globalThis.document = {
            addEventListener() {}, removeEventListener() {}, getElementById: () => null, querySelector: () => null,
            querySelectorAll: () => [], body: null, documentElement: { style: {} },
        };
        vm.runInThisContext(fs.readFileSync(fromRoot('modules/ui-helpers.js'), 'utf8'), { filename: fromRoot('modules/ui-helpers.js') });
        // 窗口里规则引擎是全局对象（chatContextPipeline 的 import 把它挂到 globalThis）；Node 里同一个文件只会导出。
        globalThis.TavernRulesEngine = require(fromRoot('modules/tavernRulesEngine.js'));
        const pipeline = await importRoot('modules/chat/chatContextPipeline.js');
        const { createSingleChatRequestOrchestrator } = await importRoot('modules/chat/singleChatRequestOrchestrator.js');
        const modules = { pipeline, orchestrator: createSingleChatRequestOrchestrator({ electronAPI: api }), chatManager: null };
        if ((fixture.surface || 'main') === 'main') {
            ({ chatManager: modules.chatManager } = await importRoot('modules/chatManager.js'));
            modules.chatManager.init({
                chatRepository: {}, electronAPI: api, uiHelper: {}, modules: {}, elements: {},
                refs: {}, mainRendererFunctions: {},
            });
        }

        const { ownerId: agentId, topicId } = fixture.request.topic;
        const agentConfig = await api.getAgentConfig(agentId);
        if (!agentConfig || agentConfig.error) throw new Error(`读不到 Agent 配置：${agentConfig?.error}`);
        const stored = await api.getChatHistory(agentId, topicId);
        if (!Array.isArray(stored)) throw new Error(`读不到历史：${stored?.error}`);
        const history = stored.filter(message => !message.isThinking);
        const outcome = await surface({
            api, settings, agentConfig, history, fixture, messageId: fixture.request.id, agentId, topicId, modules,
        }).catch(error => ({ thrown: error }));
        globalThis.fetch = realFetch;
        if (!captured) {
            throw new Error(`旧链路没有发出请求：${outcome?.thrown?.stack || JSON.stringify(outcome)}`);
        }

        const { vcpServerEndpoint } = require(fromRoot('modules/utils/vcpServerRoutes.js'));
        return {
            // 这段 JSON 的全部字节就是上游收到的请求体。
            body: captured.body,
            meta: {
                topic: fixture.request.topic,
                id: fixture.request.id,
                transport: {
                    url: captured.url,
                    interruptUrl: vcpServerEndpoint(settings.vcpServerUrl, 'interrupt'),
                    apiKey: String(captured.authorization || '').replace(/^Bearer /, ''),
                },
                name: agentConfig.name || agentId,
            },
            materials,
            logs,
        };
    } finally {
        Object.assign(console, original);
        fs.rmSync(work, { recursive: true, force: true });
    }
}

const bodyFile = path.join(fixtureDir, 'expected.body.json');
const metaFile = path.join(fixtureDir, 'expected.meta.json');
const materialsFile = path.join(fixtureDir, 'recorded.materials.json');

let result;
try {
    result = await record();
} catch (error) {
    console.error(error?.stack || String(error));
    process.exit(1);
}
const meta = JSON.stringify(result.meta, null, 2);
const materials = JSON.stringify(result.materials, null, 2);

if (mode === '--write') {
    // 请求体不加换行：文件的全部字节就是请求体。
    fs.writeFileSync(bodyFile, result.body);
    fs.writeFileSync(metaFile, meta);
    fs.writeFileSync(materialsFile, materials);
    console.log(`${path.basename(fixtureDir)}: ${Buffer.byteLength(result.body)} 字节`);
} else if (mode === '--check') {
    const expected = fs.readFileSync(bodyFile, 'utf8');
    if (expected !== result.body) {
        let at = 0;
        while (at < expected.length && expected[at] === result.body[at]) at++;
        console.error(`${path.basename(fixtureDir)}: 请求体在第 ${at} 个字符处不同\n  期望: ${JSON.stringify(expected.slice(Math.max(0, at - 40), at + 80))}\n  实际: ${JSON.stringify(result.body.slice(Math.max(0, at - 40), at + 80))}`);
        process.exit(1);
    }
    if (fs.readFileSync(materialsFile, 'utf8') !== materials) {
        console.error(`${path.basename(fixtureDir)}: 录下的材料不同\n${materials}`);
        process.exit(1);
    }
    console.log(`${path.basename(fixtureDir)}: 一致`);
} else {
    if (mode === '--logs') for (const [level, text] of result.logs) console.error(`[${level}] ${text}`);
    process.stdout.write(result.body);
}
// 主进程模块留有定时器与文件句柄；结果已经拿到，直接结束。
process.exit(0);
