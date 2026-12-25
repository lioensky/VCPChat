// 无窗口地跑一遍“主窗口单聊请求体”的真实组装链路，得到核心今天会发给上游的请求体字节。
// 窗口侧用真实的 coreReplyRequest / chatContextPipeline / chatManager.createRequestTextOptions，
// 主进程侧用真实的 chatHandlers.sendToVCP（forCore 分支）；只有 IPC 这一层和运行态（见 fixture.json 的 runtime）是替身。
// 一个进程只能跑一份夹具：时区、模块单例（规则缓存、挂钩、IPC 注册）都是进程级的。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const fromRoot = (...parts) => path.join(ROOT, ...parts);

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
export function createWorkspaceIndex(workspaces = []) {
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

export async function buildCoreRequest(fixtureDir, { keepWorkDir = false } = {}) {
    const fixture = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'fixture.json'), 'utf8'));
    const runtime = fixture.runtime || {};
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
        // 真实模块会改仓库里的 AppData/model_usage_stats.json。
        stubModule(fromRoot('modules/modelUsageTracker.js'), { recordModelUsage: async () => {} });
        if (runtime.projectHome) {
            // sendToVCP 只在 ProjectForge 已加载（require.cache 里有它）时读首页；首页内容含运行中服务的待办，属于运行态。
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

        // 重放时顺手记下“只有 Electron 一侧能给出”的材料：Rust 核心的测试可以拿它们当作主进程的答复。
        const materials = { systemAppend: null, sanitized: [], workspace: [] };
        const sanitizer = require(fromRoot('modules/contextSanitizer.js'));
        const sanitize = sanitizer.sanitizeContent.bind(sanitizer);
        sanitizer.sanitizeContent = (content, keepThoughtChains = false) => {
            const markdown = sanitize(content, keepThoughtChains);
            // 只记真正进了 HTML → Markdown 转换的文本（与 sanitizeContent 开头的三道判断一致）。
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
            const emotionPrompt = await import(pathToFileURL(fromRoot('modules/emotion/emotionPrompt.js')).href);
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

        const sender = { id: 1, isDestroyed: () => false, send() {}, on() {}, once() {}, off() {}, removeListener() {} };
        const mainWindow = { webContents: sender, isDestroyed: () => false };
        const answers = [];
        const chatCore = {
            isWaiting: id => id === fixture.request.id,
            prepared: async answer => { answers.push(answer); return { success: true }; },
            track() {},
            abandon() {},
        };
        const chatHandlers = require(fromRoot('modules/ipc/chatHandlers.js'));
        chatHandlers.initialize(mainWindow, {
            AGENT_DIR, USER_DATA_DIR, APP_DATA_ROOT_IN_PROJECT: APP_DATA,
            agentConfigManager, historyMutationQueue, chatCore,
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
        // main.html 用 script 标签加载规则引擎，它在窗口里是全局对象；Node 里同一个文件只会导出。
        globalThis.TavernRulesEngine = require(fromRoot('modules/tavernRulesEngine.js'));
        const { chatManager } = await import(pathToFileURL(fromRoot('modules/chatManager.js')).href);
        chatManager.init({
            chatRepository: {}, electronAPI: api, uiHelper: {}, modules: {}, elements: {},
            refs: {}, mainRendererFunctions: {},
        });
        const { prepareCoreReply } = await import(pathToFileURL(fromRoot('modules/chat/coreReplyRequest.js')).href);
        await prepareCoreReply({
            request: structuredClone(fixture.request), api, settings,
            createRequestTextOptions: chatManager.createRequestTextOptions,
        });

        if (answers.length !== 1 || !answers[0].request) throw new Error('主进程没有把请求体交给核心');
        const { body, ...rest } = answers[0].request;
        return {
            // 核心按原始字节转发这段 JSON（RawValue），所以它就是上游收到的请求体。
            body: JSON.stringify(body),
            meta: { topic: answers[0].topic, id: answers[0].id, ...rest },
            materials,
            logs,
        };
    } finally {
        Object.assign(console, original);
        if (!keepWorkDir) fs.rmSync(work, { recursive: true, force: true });
    }
}
