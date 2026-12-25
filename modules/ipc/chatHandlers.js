const { vcpChatUrl, vcpServerEndpoint } = require('../utils/vcpServerRoutes');
// modules/ipc/chatHandlers.js
const { ipcMain, dialog, BrowserWindow } = require('electron');
const fs = require('fs-extra');
const path = require('path');
const crypto = require('crypto');
const contextSanitizer = require('../contextSanitizer');
const { SenderTaskRegistry } = require('../services/senderTaskRegistry');
const { createToolLoopHandoff } = require('../services/toolLoopHandoff');
const {
    resolveRememberedAttachmentDirectory,
    rememberAttachmentDirectory
} = require('../services/attachmentDialogState');
const topicTitleManager = require('../../Groupmodules/topicTitleManager');
const { accumulateFirstRoundUsage, beginTrajectoryCall, clearTrajectoryOf, normalizeUsage, sessionKeyFromContext, sourceFromContext } = require('../modelTrajectory');
const { observeAgentMood, teeCall } = require('../agentMood');
const { HistoryMutationQueue, conversationKey } = require('../services/historyMutationQueue');
const workspaceHandlers = require('./workspaceHandlers');
const { removeSideChatChildrenOfParent } = require('./sideChatHandlers');
const { hostHooks } = require('../hostHooks');
const { describeChatRequestError, readChatHttpError, chatResponseError } = require('../chatRequestError');
const { createSleepStreamIdle, getChatStreamDispatcher } = require('../chat/sleepStreamIdle');
const { createSleepStreamRequests } = require('../chat/sleepStreamRequests');
const { applyHostedNativeFc } = require('../chat/hostedNativeFc');
const { createGroupStreamHistory } = require('../../Groupmodules/groupHostedHistory');
const { createTopicMarkerStore, normalizeTopicMarker } = require('../services/topicMarkerStore');
const { calculateTopicUnreadCount, isAuthoritativeUnreadSource } = require('../shared/topicUnread');
const { isUntitled: isUntitledTopicTitle } = require('../shared/topicTitleInput');

/**
 * 若 filePath 属于已登记工作区且是文本/代码文件，创建真实路径实时引用；否则返回 null，
 * 调用方继续走复制附件逻辑。超出大小上限等失败同样回退复制，不阻断附件添加。
 */
function inferMediaMimeHint(filePath, fallbackHint = 'application/octet-stream') {
    if (fallbackHint && fallbackHint !== 'application/octet-stream') return fallbackHint;
    const ext = path.extname(String(filePath || '')).toLowerCase();
    if (['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(ext)) {
        const mimeExt = ext.substring(1) === 'jpg' ? 'jpeg' : ext.substring(1);
        return `image/${mimeExt}`;
    }
    if (['.mp3', '.wav', '.ogg', '.flac', '.aac', '.aiff'].includes(ext)) {
        const mimeExt = ext.substring(1);
        return `audio/${mimeExt === 'mp3' ? 'mpeg' : mimeExt}`;
    }
    if (['.mp4', '.webm'].includes(ext)) {
        return `video/${ext.substring(1)}`;
    }
    if (['.md', '.txt'].includes(ext)) {
        return 'text/plain';
    }
    return fallbackHint || 'application/octet-stream';
}

async function resolveConversationBaseDir(ownerType, ownerId) {
    try {
        const conversationContext = require('../services/conversationContext');
        if (ownerId && ['agent', 'group'].includes(ownerType)) {
            const ctx = await conversationContext.resolve({ type: ownerType, id: ownerId });
            if (ctx?.success && ctx.activeWorkspaceId && Array.isArray(ctx.workspaces)) {
                const activeWs = ctx.workspaces.find(ws => ws.id === ctx.activeWorkspaceId && ws.enabled !== false);
                if (activeWs?.path) return activeWs.path;
            }
        }
    } catch { /* ConversationContext 未就绪时回退全局工作区状态 */ }

    const index = workspaceHandlers.getWorkspaceIndex?.();
    const activeId = workspaceHandlers.getActiveWorkspaceId?.();
    if (index) {
        const enabled = index.list().filter(ws => ws.enabled !== false);
        if (activeId) {
            const matched = enabled.find(ws => ws.id === activeId);
            if (matched?.path) return matched.path;
        }
        if (enabled.length === 1) return enabled[0].path;
    }
    return null;
}

function resolveCandidateFilePath(rawInputPath, baseDir = null) {
    const fileManager = require('../fileManager');
    if (typeof rawInputPath !== 'string') return '';
    const trimmed = rawInputPath.trim();
    if (!trimmed) return '';

    // 支持在 @{"alias/sub/file.js"} 中按已启用工作区别名前缀定位
    if (!path.isAbsolute(trimmed) && !trimmed.startsWith('~') && !trimmed.startsWith('file://')) {
        const normalized = trimmed.replace(/\\/g, '/').replace(/^@/, '');
        const slashIdx = normalized.indexOf('/');
        if (slashIdx > 0) {
            const headAlias = normalized.slice(0, slashIdx);
            const index = workspaceHandlers.getWorkspaceIndex?.();
            const byAlias = index?.findByAlias?.(headAlias);
            if (byAlias?.config?.path) {
                const rest = normalized.slice(slashIdx + 1);
                return path.resolve(byAlias.config.path, ...rest.split('/'));
            }
        }
    }
    return fileManager.cleanFileSource(trimmed, { baseDir });
}

async function tryCreateWorkspaceLiveReference(filePath, displayName, fileTypeHint, options = {}) {
    if (typeof filePath !== 'string' || !filePath) return null;
    const fileManager = require('../fileManager');
    const owner = workspaceHandlers.resolveWorkspaceFile(filePath);
    if (!owner || !fileManager.isLiveReferenceCandidate(owner.absolutePath, { workspace: true })) return null;
    try {
        const liveRef = await fileManager.createLiveFileReference(
            owner.absolutePath,
            displayName || path.basename(owner.absolutePath),
            fileTypeHint || 'text/plain',
            {
                workspace: { workspaceId: owner.workspaceId, alias: owner.alias, relPath: owner.relPath },
                allowOversize: options.allowOversize === true,
                allowBinaryPathOnly: options.allowBinaryPathOnly === true,
            }
        );
        console.log(`[ChatHandlers] Attached workspace live reference ${owner.alias}:${owner.relPath}`);
        return liveRef;
    } catch (error) {
        if (error?.code === 'LIVE_REFERENCE_OVERSIZE' && options.interactiveOversize === true) {
            throw error;
        }
        console.warn(`[ChatHandlers] Workspace live reference failed for ${filePath}, falling back to copy:`, error.message);
        return null;
    }
}

/**
 * 统一处理本地路径的附件创建策略（常规模式 vs 源文件实时链路模式 + 超限候选识别）。
 */
async function processLocalPathAttachment({
    rawPath,
    displayName,
    fileTypeHint,
    agentId,
    topicId,
    linkMode = 'default',
    allowOversize = false,
    interactiveOversize = false,
    baseDir = null,
}) {
    const fileManager = require('../fileManager');
    const resolvedPath = resolveCandidateFilePath(rawPath, baseDir);
    if (!resolvedPath) {
        return { kind: 'error', name: displayName || String(rawPath || '未知路径'), error: '无效的文件路径' };
    }

    let stat;
    try {
        stat = await fs.stat(resolvedPath);
    } catch (err) {
        const reason = err?.code === 'ENOENT' ? `路径未找到: ${rawPath}` : (err?.message || String(err));
        return { kind: 'error', path: resolvedPath, name: displayName || path.basename(resolvedPath), error: reason, code: err?.code };
    }

    if (stat.isDirectory()) {
        return {
            kind: 'error',
            path: resolvedPath,
            name: displayName || path.basename(resolvedPath),
            error: `该路径是文件夹而非具体文件: ${resolvedPath}`,
            code: 'EISDIR',
        };
    }
    if (!stat.isFile()) {
        return {
            kind: 'error',
            path: resolvedPath,
            name: displayName || path.basename(resolvedPath),
            error: `不支持的特殊文件系统对象: ${resolvedPath}`,
        };
    }

    const effectiveName = displayName || path.basename(resolvedPath);
    const effectiveMime = inferMediaMimeHint(resolvedPath, fileTypeHint);
    const isSourceMode = linkMode === 'source';

    // 1. 多媒体与富文档（图片/音视频/PDF/Office）始终走既有 storeFile 快照管线，保护多模态预览与稳定性
    if (fileManager.isManagedMediaOrOfficeFile(resolvedPath)) {
        const stored = await fileManager.storeFile(resolvedPath, effectiveName, agentId, topicId, effectiveMime);
        return { kind: 'attachment', attachment: stored };
    }

    // 2. 落在已登记工作区内：无论左键常规模式还是右键源文件模式，均优先建立工作区实时引用
    const wsOwner = workspaceHandlers.resolveWorkspaceFile(resolvedPath);
    if (wsOwner && (isSourceMode || fileManager.isLiveReferenceCandidate(wsOwner.absolutePath, { workspace: true }))) {
        try {
            const wsRef = await fileManager.createLiveFileReference(
                wsOwner.absolutePath,
                effectiveName,
                effectiveMime,
                {
                    workspace: { workspaceId: wsOwner.workspaceId, alias: wsOwner.alias, relPath: wsOwner.relPath },
                    allowOversize,
                    allowBinaryPathOnly: isSourceMode,
                    allowSniffText: isSourceMode,
                }
            );
            return { kind: 'attachment', attachment: wsRef };
        } catch (error) {
            if (error?.code === 'LIVE_REFERENCE_OVERSIZE' && interactiveOversize) {
                return {
                    kind: 'oversize',
                    candidate: {
                        path: wsOwner.absolutePath,
                        name: effectiveName,
                        size: stat.size,
                        hardCapExceeded: stat.size > fileManager.MAX_OVERSIZE_LIVE_BYTES,
                        linkMode: isSourceMode ? 'source' : 'default',
                    },
                };
            }
            if (isSourceMode) {
                return { kind: 'error', path: resolvedPath, name: effectiveName, error: error.message };
            }
            // 非交互式旧入口回退复制
        }
    }

    // 3. 工作区外的显式源文件链路模式（右键回形针 / @{...} 路径语法）：零复制建立 external 实时引用（二进制自动转为仅路径拦截说明）
    if (isSourceMode) {
        try {
            const extRef = await fileManager.createLiveFileReference(
                resolvedPath,
                effectiveName,
                effectiveMime,
                {
                    external: true,
                    allowOversize,
                    allowBinaryPathOnly: true,
                    allowSniffText: true,
                }
            );
            return { kind: 'attachment', attachment: extRef };
        } catch (error) {
            if (error?.code === 'LIVE_REFERENCE_OVERSIZE' && interactiveOversize) {
                return {
                    kind: 'oversize',
                    candidate: {
                        path: resolvedPath,
                        name: effectiveName,
                        size: stat.size,
                        hardCapExceeded: stat.size > fileManager.MAX_OVERSIZE_LIVE_BYTES,
                        linkMode: 'source',
                    },
                };
            }
            return { kind: 'error', path: resolvedPath, name: effectiveName, error: error.message };
        }
    }

    // 4. 常规模式下的工作区外普通文件：维持原有 storeFile 内容寻址复制
    const stored = await fileManager.storeFile(resolvedPath, effectiveName, agentId, topicId, effectiveMime);
    return { kind: 'attachment', attachment: stored };
}

function stableStringify(value) {
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return `[${value.map(item => stableStringify(item)).join(',')}]`;
    }
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function extractTextForHash(content) {
    if (typeof content === 'string') {
        return content;
    }
    if (Array.isArray(content)) {
        return content
            .filter(part => part && part.type === 'text' && typeof part.text === 'string')
            .map(part => part.text)
            .join('\n');
    }
    if (content && typeof content.text === 'string') {
        return content.text;
    }
    return '';
}

function hashSentMessage(message) {
    return `sha256:${crypto.createHash('sha256').update(extractTextForHash(message.content), 'utf8').digest('hex')}`;
}

function buildVcpChatExtensionsFromMessages(messages, context = null, requestId = null, options = {}) {
    const allowPluginIntent = options.allowPluginIntent !== false && context?.isGroupMessage !== true;
    const messageTimestampBindings = [];
    messages.forEach((message, index) => {
        const meta = message && message.__vcpchatTimestampMeta;
        if (!meta || !meta.messageId || typeof meta.timestamp !== 'number') {
            return;
        }
        const role = message.role || meta.role;
        const isPluginIntent = allowPluginIntent && meta.isPluginIntent === true && role === 'assistant';
        const speakerName = typeof meta.speakerName === 'string' && meta.speakerName.trim()
            ? meta.speakerName
            : null;
        messageTimestampBindings.push({
            messageId: meta.messageId,
            role,
            timestamp: meta.timestamp,
            timestampIso: new Date(meta.timestamp).toISOString(),
            source: 'client_history',
            sentMessageHash: hashSentMessage(message),
            sentMessageIndex: index,
            // 仅对单聊且经派工/心流创建标记的 assistant 消息透传可选意图字段；非 VChat 客户端缺省时后端安全退回原行为。
            ...(isPluginIntent ? { isPluginIntent: true, ...(speakerName ? { speakerName } : {}) } : {})
        });
    });

    const requestContext = buildRequestContext(context, requestId);
    if (messageTimestampBindings.length === 0 && !requestContext) {
        return null;
    }

    return {
        schemaVersion: 1,
        messageMetadataMode: 'hash_only',
        ...(messageTimestampBindings.length > 0 ? { messageTimestampBindings } : {}),
        ...(requestContext ? { requestContext } : {})
    };
}

const PROJECT_FORGE_SERVICE = path.join(__dirname, '..', '..', 'VCPDistributedServer', 'Plugin', 'ProjectForge', 'ProjectForgeService.js');

/**
 * 话题主工作的首页（ProjectForge UpdateHome 写的），随请求带给后端做方向卡和压缩存档附页。
 * 只在 ProjectForge 已加载时读，读不到就不带，不影响请求。
 */
async function readTopicProjectHome(context) {
    const topicId = typeof context?.topicId === 'string' ? context.topicId.trim() : '';
    if (!topicId || !require.cache[PROJECT_FORGE_SERVICE]) return null;
    try {
        return await require(PROJECT_FORGE_SERVICE).topicHome(topicId);
    } catch {
        return null;
    }
}

function buildRequestContext(context, requestId) {
    if (!context || typeof context !== 'object') return null;
    const agentId = typeof context.agentId === 'string' ? context.agentId.trim() : '';
    const agentName = typeof context.agentName === 'string' ? context.agentName.trim() : '';
    const topicId = typeof context.topicId === 'string' ? context.topicId.trim() : '';
    if (!agentId && !topicId) return null;

    return {
        requestId: typeof requestId === 'string' ? requestId : undefined,
        agentId: agentId || undefined,
        agentName: agentName || undefined,
        topicId: topicId || undefined,
        ownerType: context.isGroupMessage === true ? 'group' : 'agent',
        isGroupMessage: context.isGroupMessage === true
    };
}

function stripInternalMessageMetadata(messages) {
    return messages.map(message => {
        if (!message || typeof message !== 'object') return message;
        const { __vcpchatTimestampMeta, __vcpContextCheckpoint, ...cleanMessage } = message;
        return cleanMessage;
    });
}

function omitUnsetOptionalModelParams(modelConfig = {}) {
    const normalizedConfig = { ...modelConfig };
    const optionalParamKeys = [
        'temperature',
        'contextTokenLimit',
        'max_tokens',
        'top_p',
        'top_k'
    ];

    optionalParamKeys.forEach(key => {
        const value = normalizedConfig[key];
        if (
            value === null ||
            value === undefined ||
            value === '' ||
            (typeof value === 'number' && !Number.isFinite(value))
        ) {
            delete normalizedConfig[key];
        }
    });

    return normalizedConfig;
}

/**
 * Initializes chat and topic related IPC handlers.
 * @param {BrowserWindow} mainWindow The main window instance.
 * @param {object} context - An object containing necessary context.
 * @param {string} context.AGENT_DIR - The path to the agents directory.
 * @param {string} context.USER_DATA_DIR - The path to the user data directory.
 * @param {string} context.APP_DATA_ROOT_IN_PROJECT - The path to the app data root.
 * @param {string} context.NOTES_AGENT_ID - The agent ID for notes.
 * @param {function} context.getSelectionListenerStatus - Function to get the current status of the selection listener.
 * @param {function} context.stopSelectionListener - Function to stop the selection listener.
 * @param {function} context.startSelectionListener - Function to start the selection listener.
 */
let ipcHandlersRegistered = false;
let backgroundTransport;
function getBackgroundChatTransport() {
    if (!backgroundTransport) throw new Error('中央聊天管线未初始化');
    return backgroundTransport;
}
const flowlockClaimLocks = new Map();
const vcpStreamTasks = new SenderTaskRegistry({ label: 'vcp-stream-tasks' });
let requestLanes;
let streamHost; // 应用级宿主；所有入口的开关都关闭时始终为空
const windowReplies = new Set(); // 由窗口保存的回复；退出时窗口来不及，由主进程停下并写入
let quitting = false, quitSource = null;
let stopHostedReply = () => ({ success: false, code: 'STALE_OPERATION' });
const findStreamTask = id => streamHost?.get(id) ?? requestLanes?.get(id);
const INTERRUPT_TIMEOUT_MS = 5000;
const INTERRUPT_SETTLE_MS = 3000; // 与 chatManager.js 里窗口等待收尾的时长一致

function getVcpStreamTaskSnapshot() {
    return [...vcpStreamTasks.snapshot(), ...(requestLanes?.snapshot() || []), ...(streamHost?.snapshot() || [])];
}

async function withFlowlockClaimLock(agentId, task) {
    const previous = flowlockClaimLocks.get(agentId) || Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    flowlockClaimLocks.set(agentId, previous.then(() => current));

    await previous;
    try {
        return await task();
    } finally {
        release();
        if (flowlockClaimLocks.get(agentId) === current) {
            flowlockClaimLocks.delete(agentId);
        }
    }
}

function sanitizeFlowlockRequest(request) {
    if (!request || typeof request !== 'object') return null;
    return {
        requestId: request.requestId,
        requestedByAgentId: request.requestedByAgentId,
        createdAt: request.createdAt,
        heartbeatSeconds: Math.max(1, Math.min(86400, Number.parseInt(request.heartbeatSeconds, 10) || 5)),
        prompt: typeof request.prompt === 'string' ? request.prompt : '',
        status: request.status,
        idleOnly: request.idleOnly === true,
        initialMessageId: request.initialMessageId,
    };
}

// Rust 流式数据面（docs/VChat-Stream-Core-P5-Rust.md），第一次用到才加载。
let loadedStreamCore = null;

function initialize(mainWindow, context) {
    const {
        AGENT_DIR,
        USER_DATA_DIR,
        APP_DATA_ROOT_IN_PROJECT,
        NOTES_AGENT_ID,
        getMusicState,
        fileWatcher,
        agentConfigManager,
        settingsManager,
        composerDraftStore = null,
        historyMutationQueue = new HistoryMutationQueue({ userDataDir: USER_DATA_DIR, fileWatcher })
    } = context;

    const contextService = context.topicAdmission;
    const activeHandoffs = new Map();
    const handoffs = createToolLoopHandoff({
        async sendControl(payload, transport) {
            const response = await fetch(vcpServerEndpoint(transport.url, 'interrupt'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${transport.apiKey}` },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(5000),
            });
            const receipt = await response.json();
            return response.ok && receipt.success === true
                ? receipt : { success: false, error: receipt.error || receipt.message || `HTTP ${response.status}` };
        },
    });
    context.topicAdmission?.subscribe?.(entries => handoffs.updateEntries(entries));

    // Ensure the watcher is in a clean state on initialization
    if (fileWatcher) {
        fileWatcher.stopWatching();
    }

    if (ipcHandlersRegistered) {
        return;
    }

    // 只在启动时读一次：同一次运行里归属规则不变，新旧两条提交路径不会混用。
    // 默认全部打开，设置里写 false 才走旧路径；首次运行没有设置文件，同样按打开处理。
    const saved = require('../utils/startupSettings').readStartupSettings(path.join(APP_DATA_ROOT_IN_PROJECT, 'settings.json'));
    const hosted = { // 入口 → 是否归宿主，每个入口单独开关
        main: saved.mainChatStreamHost !== false && Boolean(contextService?.queuePreview),
        side: saved.sideChatStreamHost !== false,
        assistant: saved.assistantStreamHost !== false,
        voice: saved.voiceStreamHost !== false,
    };
    let entries;
    if (Object.values(hosted).includes(true)) {
        const { createChatStreamHost, STREAM_ENTRIES } = require('../services/chatStreamHost');
        entries = STREAM_ENTRIES;
        streamHost = createChatStreamHost({
            historyQueue: historyMutationQueue, admission: contextService,
            subscriptions: (context.streamRuntime?.observe ?? (table => table))(require('../services/streamSubscriptions').createStreamSubscriptions()),
        });
    }
    // 归宿主时认当前主窗口（可能是关窗后重建的），否则仍只认启动时那个。
    const isWindow = (window, sender) => !window?.isDestroyed?.() && window?.webContents === sender;
    const currentMainWindow = () => (context.getMainWindow ? context.getMainWindow() : mainWindow);
    const isMainWindow = sender => isWindow(hosted.main ? currentMainWindow() : mainWindow, sender);
    /** 这次请求归宿主的哪个入口；null 表示走原路径。 */
    const hostEntry = (sender, context) => {
        if (!streamHost || !context?.agentId || !context.topicId || context.groupId || context.isGroupMessage) return null;
        const { agentId, topicId } = context;
        const main = isWindow(currentMainWindow(), sender);
        if (/^sidechat_\d+_[0-9a-f]+$/.test(topicId)) return hosted.side && main ? entries.side : null;
        if (topicId === 'assistant_chat') return hosted.assistant && !main ? entries.assistant : null;
        if (topicId === `voicechat_${agentId}`) return hosted.voice && !main ? entries.voice : null;
        return hosted.main && main && context.admissionToken ? entries.main : null;
    };
    ipcMain.handle('chat-stream-host:attach', (event, document) => {
        if (!streamHost || !isWindow(currentMainWindow(), event.sender)) return false;
        streamHost.attach(event.sender, document);
        return true;
    });
    ipcMain.handle('chat-stream-host:entries', () => ({ ...hosted }));
    ipcMain.handle('chat-stream-host:receipt', (event, action, scope, subject, document) =>
        streamHost?.receipt(event.sender, action, scope, subject, document) ?? null);
    ipcMain.handle('chat-stream:subscribe', (event, target, level) => streamHost?.subscribe(event.sender, target, level) ?? null);
    ipcMain.handle('chat-stream-host:retract', (event, scope, token, messages, document) =>
        (hosted.main && isMainWindow(event.sender) ? streamHost.retract(event.sender, scope, token, messages, document) : null));
    ipcMain.handle('chat-stream-host:discard', (event, scope, token, messageId, document) =>
        (hosted.main && isMainWindow(event.sender) ? streamHost.discard(event.sender, scope, token, messageId, document) : null));
    ipcMain.on('chat-stream:unsubscribe', (event, subscriptionId) => streamHost?.unsubscribe(event.sender, subscriptionId));
    ipcMain.on('chat-stream:leave', (event, scope, discarded) => streamHost?.leave(event.sender, scope, discarded));
    ipcMain.on('chat-stream:ack', (event, message) => streamHost?.acknowledge(event.sender, message));

    ipcMain.handle('composer-drafts:take', async () => {
        if (!composerDraftStore) return { success: true, drafts: {} };
        return composerDraftStore.takePersisted();
    });

    ipcMain.on('composer-drafts:patch', (_event, patch) => {
        composerDraftStore?.applyPatch(patch);
    });

    ipcMain.handle('claim-pending-flowlock-topic', async (event, agentId, constraints = {}) => {
        if (!agentId) {
            return { success: false, code: 'INVALID_AGENT', error: '缺少 agentId。' };
        }

        return withFlowlockClaimLock(agentId, async () => {
            try {
                if (!agentConfigManager) {
                    return { success: false, code: 'MANAGER_UNAVAILABLE', error: 'AgentConfigManager 未初始化。' };
                }

                const completingMessageId = typeof constraints.completingMessageId === 'string' && constraints.completingMessageId.trim()
                    ? constraints.completingMessageId.trim()
                    : null;
                const activeSnapshot = { tasks: getVcpStreamTaskSnapshot() };
                const hasOtherActiveStreamForAgent = Array.isArray(activeSnapshot?.tasks)
                    && activeSnapshot.tasks.some(task =>
                        task?.agentId === agentId
                        && !task?.isGroupMessage
                        && (!completingMessageId || task.messageId !== completingMessageId)
                    );
                if (hasOtherActiveStreamForAgent) {
                    return {
                        success: false,
                        code: 'AGENT_STREAM_ACTIVE',
                        error: '目标 Agent 当前仍有正在执行的单聊流或工具循环，延后认领。'
                    };
                }

                const config = await agentConfigManager.readAgentConfig(agentId);
                const topics = Array.isArray(config.topics) ? config.topics : [];
                const requestId = typeof constraints.requestId === 'string' && constraints.requestId.trim()
                    ? constraints.requestId.trim()
                    : null;
                const topicId = typeof constraints.topicId === 'string' && constraints.topicId.trim()
                    ? constraints.topicId.trim()
                    : null;
                const strictConflict = constraints.strictConflict === true;
                const createdAfter = Number.isFinite(constraints.createdAfter) ? constraints.createdAfter : null;
                const candidates = [];

                for (const topic of topics) {
                    const request = sanitizeFlowlockRequest(topic.flowlockRequest);
                    if (!request || request.status !== 'pending') continue;
                    if (request.requestedByAgentId !== agentId) continue;
                    if (request.idleOnly && constraints.skipIdleOnly === true) continue;
                    if (requestId && request.requestId !== requestId) continue;
                    if (topicId && topic.id !== topicId) continue;
                    if (createdAfter !== null && request.createdAt < createdAfter) continue;

                    const historyPath = path.join(USER_DATA_DIR, agentId, 'topics', topic.id, 'history.json');
                    if (!await fs.pathExists(historyPath)) {
                        await agentConfigManager.updateAgentConfig(agentId, existing => ({
                            ...existing,
                            topics: (existing.topics || []).map(item => item.id === topic.id
                                ? {
                                    ...item,
                                    flowlockRequest: {
                                        ...item.flowlockRequest,
                                        status: 'rejected',
                                        rejectedAt: Date.now(),
                                        rejectionReason: 'topic_history_missing'
                                    }
                                }
                                : item)
                        }));
                        continue;
                    }
                    if (request.idleOnly) {
                        const history = await historyMutationQueue.read({ itemId: agentId, itemType: 'agent', topicId: topic.id });
                        const initialIndex = history.findIndex(message => message.id === request.initialMessageId);
                        if (initialIndex < 0 || !history.slice(initialIndex + 1).some(message =>
                            message.role === 'assistant' && message.admissionTerminal === true
                            && message.agentId === agentId && !message.isThinking && !message.isPendingStream
                            && message.finishReason !== 'error'
                            && !/^\s*\[ERROR\]/i.test(typeof message.content === 'string' ? message.content : '')
                        )) continue;
                    }
                    candidates.push({ topic, request });
                }

                if (candidates.length === 0) {
                    return { success: false, code: 'NOT_FOUND', error: '没有符合约束的 pending Flowlock 请求。' };
                }
                if (candidates.length > 1 && strictConflict && !requestId && !topicId) {
                    return {
                        success: false,
                        code: 'CONFLICT',
                        error: '存在多个 pending Flowlock 请求，拒绝隐式选择。',
                        conflicts: candidates.map(({ topic, request }) => ({
                            topicId: topic.id,
                            requestId: request.requestId,
                            createdAt: request.createdAt
                        }))
                    };
                }

                candidates.sort((left, right) => {
                    const leftTime = Number(left.request.createdAt || left.topic.createdAt || 0);
                    const rightTime = Number(right.request.createdAt || right.topic.createdAt || 0);
                    return rightTime - leftTime;
                });

                const [{ topic, request }, ...staleCandidates] = candidates;
                const staleRequestIds = new Set(request.idleOnly ? [] : staleCandidates
                    .filter(entry => !entry.request.idleOnly).map(entry => entry.request.requestId));
                const now = Date.now();
                let claimed = false;
                await agentConfigManager.updateAgentConfig(agentId, existing => ({
                    ...existing,
                    topics: (existing.topics || []).map(item => {
                        if (item.id === topic.id) {
                            const current = item.flowlockRequest;
                            if (!current || current.requestId !== request.requestId || current.status !== 'pending') {
                                return item;
                            }
                            claimed = true;
                            return {
                                ...item,
                                flowlockRequest: {
                                    ...current,
                                    status: 'consumed',
                                    consumedAt: now
                                }
                            };
                        }
                        if (!requestId && !topicId
                            && item.flowlockRequest?.status === 'pending'
                            && staleRequestIds.has(item.flowlockRequest.requestId)) {
                            return {
                                ...item,
                                flowlockRequest: {
                                    ...item.flowlockRequest,
                                    status: 'superseded',
                                    supersededByRequestId: request.requestId,
                                    supersededAt: now
                                }
                            };
                        }
                        return item;
                    })
                }));

                if (!claimed) {
                    return { success: false, code: 'ALREADY_CLAIMED', error: '请求已被消费或状态已变化。' };
                }

                return {
                    success: true,
                    claim: {
                        agentId,
                        topicId: topic.id,
                        topicName: topic.name,
                        requestId: request.requestId,
                        heartbeatSeconds: request.heartbeatSeconds,
                        prompt: request.prompt,
                        createdAt: request.createdAt,
                        ...(request.idleOnly ? { idleOnly: true } : {}),
                    }
                };
            } catch (error) {
                console.error(`[Flowlock Claim] Failed for agent ${agentId}:`, error);
                return { success: false, code: 'CLAIM_FAILED', error: error.message };
            }
        });
    });

    ipcMain.handle('restore-flowlock-claim', async (event, agentId, requestId, reason = 'session_creation_failed') => {
        if (!agentId || !requestId || !agentConfigManager) {
            return { success: false, error: '缺少恢复认领所需参数。' };
        }

        return withFlowlockClaimLock(agentId, async () => {
            let restored = false;
            await agentConfigManager.updateAgentConfig(agentId, existing => ({
                ...existing,
                topics: (existing.topics || []).map(topic => {
                    const request = topic.flowlockRequest;
                    if (!request || request.requestId !== requestId || request.status !== 'consumed') {
                        return topic;
                    }
                    restored = true;
                    return {
                        ...topic,
                        flowlockRequest: {
                            ...request,
                            status: 'pending',
                            consumedAt: undefined,
                            lastRestoreAt: Date.now(),
                            lastRestoreReason: reason
                        }
                    };
                })
            }));
            return restored
                ? { success: true }
                : { success: false, error: '未找到可恢复的 consumed 请求。' };
        });
    });

    ipcMain.handle('list-pending-flowlock-topics', async () => {
        const result = [];
        try {
            const entries = await fs.readdir(AGENT_DIR, { withFileTypes: true });
            for (const entry of entries) {
                if (!entry.isDirectory()) continue;
                const agentId = entry.name;
                try {
                    const config = agentConfigManager
                        ? await agentConfigManager.readAgentConfig(agentId)
                        : await fs.readJson(path.join(AGENT_DIR, agentId, 'config.json'));
                    for (const topic of (config.topics || [])) {
                        const request = sanitizeFlowlockRequest(topic.flowlockRequest);
                        if (request?.status === 'pending' && request.requestedByAgentId === agentId) {
                            result.push({
                                agentId,
                                topicId: topic.id,
                                topicName: topic.name,
                                requestId: request.requestId,
                                createdAt: request.createdAt,
                                ...(request.idleOnly ? { idleOnly: true } : {}),
                            });
                        }
                    }
                } catch (error) {
                    console.warn(`[Flowlock Recovery] Skipping invalid agent ${agentId}:`, error.message);
                }
            }
            return { success: true, requests: result };
        } catch (error) {
            return { success: false, error: error.message, requests: [] };
        }
    });

    ipcMain.handle('save-topic-order', async (event, agentId, orderedTopicIds) => {
        if (!agentId || !Array.isArray(orderedTopicIds)) {
            return { success: false, error: '无效的 agentId 或 topic IDs' };
        }
        try {
            if (agentConfigManager) {
                await agentConfigManager.updateAgentConfig(agentId, config => {
                    if (!config.topics || !Array.isArray(config.topics)) {
                        console.error(`保存Agent ${agentId} 的话题顺序失败: 配置文件损坏或缺少话题列表。`);
                        return config;
                    }
                    const topicMap = new Map(config.topics.map(topic => [topic.id, topic]));
                    const newTopicsArray = [];
                    orderedTopicIds.forEach(id => {
                        if (topicMap.has(id)) {
                            newTopicsArray.push(topicMap.get(id));
                            topicMap.delete(id);
                        }
                    });
                    newTopicsArray.push(...topicMap.values());
                    return { ...config, topics: newTopicsArray };
                });
            } else {
                console.error(`AgentConfigManager not available, cannot safely save topic order for agent ${agentId}`);
                return { success: false, error: 'AgentConfigManager 未初始化，无法安全保存话题顺序。' };
            }
            return { success: true };
        } catch (error) {
            console.error(`Error saving topic order for agent ${agentId}:`, error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('save-group-topic-order', async (event, groupId, orderedTopicIds) => {
        if (!groupId || !Array.isArray(orderedTopicIds)) {
            return { success: false, error: '无效的 groupId 或 topic IDs' };
        }
        try {
            conversationKey({ itemType: 'group', itemId: groupId, topicId: 'order' });
            const { mutateGroupConfig } = require('../../Groupmodules/groupchat');
            const result = await mutateGroupConfig(groupId, config => {
                const byId = new Map((Array.isArray(config.topics) ? config.topics : []).map(topic => [topic.id, topic]));
                const topics = [];
                for (const id of orderedTopicIds) {
                    if (!byId.has(id)) continue;
                    topics.push(byId.get(id));
                    byId.delete(id);
                }
                return { topics: [...topics, ...byId.values()] };
            });
            return result.success ? { success: true } : result;
        } catch (error) {
            console.error(`Error saving topic order for group ${groupId}:`, error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('get-topic-activity-times', (_event, itemId, topicIds) =>
        historyMutationQueue.getActivityTimes(itemId, topicIds));

    ipcMain.handle('search-topics-by-content', async (event, itemId, itemType, searchTerm) => {
        if (!itemId || !itemType || typeof searchTerm !== 'string' || searchTerm.trim() === '') {
            return { success: false, error: 'Invalid arguments for topic content search.', matchedTopicIds: [] };
        }
        const searchTermLower = searchTerm.toLowerCase();
        const matchedTopicIds = [];

        try {
            let itemConfig;
            let basePath = itemType === 'agent' ? AGENT_DIR : path.join(APP_DATA_ROOT_IN_PROJECT, 'AgentGroups');
            const configPath = path.join(basePath, itemId, 'config.json');

            if (await fs.pathExists(configPath)) {
                itemConfig = await fs.readJson(configPath);
            }

            if (!itemConfig || !itemConfig.topics || !Array.isArray(itemConfig.topics)) {
                return { success: true, matchedTopicIds: [] };
            }

            for (const topic of itemConfig.topics) {
                const historyFilePath = path.join(USER_DATA_DIR, itemId, 'topics', topic.id, 'history.json');
                if (await fs.pathExists(historyFilePath)) {
                    try {
                        const history = await fs.readJson(historyFilePath);
                        if (Array.isArray(history)) {
                            for (const message of history) {
                                if (message.content && typeof message.content === 'string' && message.content.toLowerCase().includes(searchTermLower)) {
                                    matchedTopicIds.push(topic.id);
                                    break;
                                }
                            }
                        }
                    } catch (e) {
                        console.error(`Error reading history for ${itemType} ${itemId}, topic ${topic.id}:`, e);
                    }
                }
            }
            return { success: true, matchedTopicIds: [...new Set(matchedTopicIds)] };
        } catch (error) {
            console.error(`Error searching topic content for ${itemType} ${itemId}:`, error);
            return { success: false, error: error.message, matchedTopicIds: [] };
        }
    });

    ipcMain.handle('save-agent-topic-title', async (event, agentId, topicId, newTitle, options = {}) => {
        const isSafeSegment = value => typeof value === 'string'
            && value.trim().length > 0
            && value !== '.'
            && value !== '..'
            && !/[\\/\0]/.test(value);
        const trimmedTitle = typeof newTitle === 'string'
            ? Array.from(
                newTitle
                    .replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]+/g, ' ')
                    .replace(/\s+/g, ' ')
                    .trim()
            ).slice(0, 200).join('')
            : '';
        if (!isSafeSegment(agentId) || !isSafeSegment(topicId) || !trimmedTitle) {
            return { success: false, error: "保存话题标题失败: agentId、topicId 或 newTitle 未提供或包含非法字符。" };
        }
        const onlyIfDefault = Boolean(options?.onlyIfDefault);
        try {
            if (agentConfigManager) {
                return await agentConfigManager.runAgentOperation(agentId, async () => {
                    const { configPath } = agentConfigManager.getAgentPaths(agentId);
                    if (!await fs.pathExists(configPath)) {
                        throw new Error('AGENT_DELETED');
                    }
                    const existingConfig = await agentConfigManager.readAgentConfig(agentId);
                    if (!existingConfig.topics || !Array.isArray(existingConfig.topics)) {
                        return { success: false, skipped: true, error: '话题不存在或已被删除。', topics: [] };
                    }
                    const topicIndex = existingConfig.topics.findIndex(t => t.id === topicId);
                    if (topicIndex === -1) {
                        return { success: false, skipped: true, error: '话题不存在或已被删除。', topics: existingConfig.topics };
                    }
                    if (onlyIfDefault && !isUntitledTopicTitle(existingConfig.topics[topicIndex].name, 'agent')) {
                        return { success: false, skipped: true, topics: existingConfig.topics };
                    }
                    const updatedConfig = { ...existingConfig, topics: [...existingConfig.topics] };
                    updatedConfig.topics[topicIndex] = { ...updatedConfig.topics[topicIndex], name: trimmedTitle };
                    await agentConfigManager.writeAgentConfig(agentId, updatedConfig, { requireExisting: true });
                    return { success: true, topics: updatedConfig.topics };
                });
            } else {
                console.error(`AgentConfigManager not available, cannot safely save topic title for agent ${agentId}`);
                return { success: false, error: 'AgentConfigManager 未初始化，无法安全保存话题标题。' };
            }
        } catch (error) {
            const errorMessage = error?.code === 'ENOENT' ? 'AGENT_DELETED' : error.message;
            console.error(`保存Agent ${agentId} 话题 ${topicId} 标题为 "${trimmedTitle}" 失败:`, error);
            return { success: false, error: errorMessage };
        }
    });

    ipcMain.handle('regenerate-agent-topic-title', async (event, agentId, topicId) => {
        const isSafeSegment = value => typeof value === 'string'
            && value.trim().length > 0
            && value !== '.'
            && value !== '..'
            && !/[\\/\0]/.test(value);
        if (!isSafeSegment(agentId) || !isSafeSegment(topicId)) {
            return { success: false, error: 'Agent ID 或话题 ID 不能为空或包含非法路径字符。' };
        }
        try {
            const agentConfig = agentConfigManager
                ? await agentConfigManager.readAgentConfig(agentId)
                : await fs.readJson(path.join(AGENT_DIR, agentId, 'config.json'));
            const topic = agentConfig?.topics?.find(candidate => candidate.id === topicId);
            if (!topic) {
                return { success: false, error: `未找到 Agent 话题 ${topicId}。` };
            }

            let history = [];
            if (historyMutationQueue?.readCached) {
                history = await historyMutationQueue.readCached(
                    { itemId: agentId, itemType: 'agent', topicId },
                    { clone: true }
                );
            } else {
                const historyFile = path.join(USER_DATA_DIR, agentId, 'topics', topicId, 'history.json');
                if (await fs.pathExists(historyFile)) {
                    history = await fs.readJson(historyFile);
                }
            }
            const effectiveMessageCount = Array.isArray(history)
                ? history.filter(message => message && message.role !== 'system' && message.isThinking !== true).length
                : 0;
            if (effectiveMessageCount === 0) {
                return { success: false, error: '该话题还没有可用于生成标题的对话。' };
            }

            const settingsPath = path.join(APP_DATA_ROOT_IN_PROJECT, 'settings.json');
            let settings = {};
            if (await fs.pathExists(settingsPath)) {
                settings = await fs.readJson(settingsPath);
            }
            const globalVcpSettings = {
                vcpUrl: settings.vcpServerUrl,
                vcpApiKey: settings.vcpApiKey,
                userName: settings.userName || '用户',
                topicSummaryModel: settings.topicSummaryModel
            };
            if (!globalVcpSettings.vcpUrl) {
                return { success: false, error: '请先在全局设置中配置 VCP 服务器 URL。' };
            }

            const newTitle = await topicTitleManager.generateTitleForHistory(history, globalVcpSettings, { agentId, topicId });
            if (!newTitle) {
                return { success: false, error: 'AI 未能生成有效的话题标题。' };
            }

            let savedTopics = null;
            if (agentConfigManager) {
                let topicUpdated = false;
                const update = await agentConfigManager.updateAgentConfig(agentId, existingConfig => {
                    if (!existingConfig.topics || !Array.isArray(existingConfig.topics)) {
                        return existingConfig;
                    }
                    const updatedConfig = { ...existingConfig, topics: [...existingConfig.topics] };
                    const topicIndex = updatedConfig.topics.findIndex(t => t.id === topicId);
                    if (topicIndex !== -1) {
                        updatedConfig.topics[topicIndex] = { ...updatedConfig.topics[topicIndex], name: newTitle };
                        topicUpdated = true;
                    }
                    return updatedConfig;
                });
                if (!topicUpdated) {
                    return { success: false, error: `未找到 Agent 话题 ${topicId}。` };
                }
                savedTopics = update?.config?.topics || (await agentConfigManager.readAgentConfig(agentId)).topics;
            } else {
                const configPath = path.join(AGENT_DIR, agentId, 'config.json');
                const config = await fs.readJson(configPath);
                const topicIndex = (config.topics || []).findIndex(t => t.id === topicId);
                if (topicIndex === -1) {
                    return { success: false, error: `未找到 Agent 话题 ${topicId}。` };
                }
                config.topics[topicIndex].name = newTitle;
                await fs.writeJson(configPath, config, { spaces: 2 });
                savedTopics = config.topics;
            }

            return {
                success: true,
                newTitle,
                topics: savedTopics,
                sourceMessageCount: Math.min(effectiveMessageCount, topicTitleManager.MIN_MESSAGES_FOR_SUMMARY)
            };
        } catch (error) {
            console.error(`[ChatHandlers] 重新生成 Agent ${agentId} 话题 ${topicId} 标题失败:`, error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('get-topic-outline', async (_event, ownerId, topicId, mode) => {
        const historyPath = historyMutationQueue.getHistoryPath(ownerId, topicId);
        const service = require('../services/topicOutline');
        return mode === 'snapshot' ? service.snapshot(historyPath) : service.readOutline(historyPath);
    });

    ipcMain.handle('get-chat-history', async (event, agentId, topicId) => {
        if (!topicId) return { error: `获取Agent ${agentId} 聊天历史失败: topicId 未提供。` };
        try {
            return await historyMutationQueue.readCached(
                { itemId: agentId, itemType: 'agent', topicId },
                { clone: false }
            );
        } catch (error) {
            console.error(`获取Agent ${agentId} 话题 ${topicId} 聊天历史失败:`, error);
            return { error: error.message };
        }
    });

    ipcMain.handle('save-chat-history', async (event, agentId, topicId, history, options) => {
        if (!agentId || !topicId || !Array.isArray(history)) {
            return { success: false, error: `保存Agent ${agentId} 聊天历史失败: 参数无效。` };
        }
        try {
            await historyMutationQueue.replace(
                { itemId: agentId, itemType: 'agent', topicId }, history,
                { requireExisting: true, expectedHistory: options?.expectedHistory });
            return { success: true };
        } catch (error) {
            console.error(`保存Agent ${agentId} 话题 ${topicId} 聊天历史失败:`, error);
            return { success: false, error: error.message, code: error.code }; // 保留 CAS 等结构化失败码
        }
    });

    ipcMain.handle('get-agent-topics', async (event, agentId) => {
        try {
            let config;
            if (agentConfigManager) {
                try {
                    config = await agentConfigManager.readAgentConfig(agentId, { allowDefault: true });
                } catch (readError) {
                    console.error(`读取Agent ${agentId} 的配置失败 (get-agent-topics):`, readError);
                    return { error: `读取配置文件失败: ${readError.message}` };
                }
            } else {
                const configPath = path.join(AGENT_DIR, agentId, 'config.json');
                if (await fs.pathExists(configPath)) {
                    try {
                        config = await fs.readJson(configPath);
                    } catch (readError) {
                        console.error(`读取Agent ${agentId} 的 config.json 失败:`, readError);
                        return { error: `读取配置文件失败: ${readError.message}` };
                    }
                }
            }

            if (config && config.topics && Array.isArray(config.topics)) {
                // Part A: 历史数据兼容处理 - 自动为缺少新字段的话题添加默认值
                const normalizedTopics = config.topics.map(topic => ({
                    ...topic,

                    unread: topic.unread !== undefined ? topic.unread : false,
                    creatorSource: topic.creatorSource || 'unknown'
                }));
                return normalizedTopics;
            }
            return [];
        } catch (error) {
            console.error(`获取Agent ${agentId} 话题列表时发生意外错误:`, error);
            return { error: error.message };
        }
    });

    ipcMain.handle('create-new-topic-for-agent', async (event, agentId, topicName, isBranch = false) => {
        try {
            const newTopicId = `topic_${Date.now()}`;
            const timestamp = Date.now();

            if (agentConfigManager) {
                // 先读取当前配置以确定话题命名序号
                const currentConfig = await agentConfigManager.readAgentConfig(agentId, { allowDefault: true });
                if (currentConfig.topics && !Array.isArray(currentConfig.topics)) {
                    return { error: `配置文件已损坏: 'topics' 字段不是一个数组。` };
                }
                const existingTopics = currentConfig.topics || [];

                const newTopic = {
                    id: newTopicId,
                    name: topicName || `新话题 ${existingTopics.length + 1}`,
                    createdAt: timestamp,
                    unread: false,
                    creatorSource: "ui"
                };

                const update = await agentConfigManager.updateAgentConfig(agentId, existingConfig => ({
                    ...existingConfig,
                    topics: [newTopic, ...(existingConfig.topics || [])]
                }), { afterWrite: async () => {
                    const topicHistoryDir = path.join(USER_DATA_DIR, agentId, 'topics', newTopicId);
                    await fs.ensureDir(topicHistoryDir);
                    await fs.writeJson(path.join(topicHistoryDir, 'history.json'), [], { spaces: 2 });
                } });
                const updatedConfig = update.config;

                return { success: true, topicId: newTopicId, topicName: newTopic.name, topics: updatedConfig.topics };
            } else {
                console.error(`AgentConfigManager not available, cannot safely create topic for agent ${agentId}`);
                return { error: 'AgentConfigManager 未初始化，无法安全创建话题。' };
            }
        } catch (error) {
            console.error(`为Agent ${agentId} 创建新话题失败:`, error);
            return { error: error.message };
        }
    });

    ipcMain.handle('delete-topic', async (event, agentId, topicIdToDelete) => {
        try {
            if (agentConfigManager) {
                // 先读取当前配置进行验证
                const currentConfig = await agentConfigManager.readAgentConfig(agentId);
                if (!currentConfig.topics || !Array.isArray(currentConfig.topics)) {
                    return { error: `配置文件损坏或缺少话题列表。` };
                }
                const targetTopic = currentConfig.topics.find(t => t.id === topicIdToDelete);
                if (!targetTopic) {
                    return { error: `未找到要删除的话题 ID: ${topicIdToDelete}` };
                }
                if (targetTopic.marker?.deleteProtected === true) {
                    return {
                        success: false,
                        code: 'TOPIC_DELETE_PROTECTED',
                        error: `话题 "${targetTopic.name || topicIdToDelete}" 已开启防误删保护，请先解除保护后再删除。`
                    };
                }

                const replacementTimestamp = Date.now();
                const replacementTopicId = `topic_${replacementTimestamp}`;
                let replacementCreated = false;
                let remainingTopics;
                await agentConfigManager.updateAgentConfig(agentId, existingConfig => {
                    const lockedTopic = (existingConfig.topics || []).find(topic => topic.id === topicIdToDelete);
                    if (lockedTopic?.marker?.deleteProtected === true) {
                        const protectionError = new Error(`话题 "${lockedTopic.name || topicIdToDelete}" 已开启防误删保护，请先解除保护后再删除。`);
                        protectionError.code = 'TOPIC_DELETE_PROTECTED';
                        throw protectionError;
                    }
                    let filtered = (existingConfig.topics || []).filter(topic => topic.id !== topicIdToDelete);
                    if (filtered.length === 0) {
                        filtered = [{
                            id: replacementTopicId,
                            name: "主要对话",
                            createdAt: replacementTimestamp
                        }];
                        replacementCreated = true;
                    }
                    remainingTopics = filtered;
                    return { ...existingConfig, topics: filtered };
                }, { afterWrite: async () => {
                    if (replacementCreated) {
                        const replacementTopicHistoryDir = path.join(USER_DATA_DIR, agentId, 'topics', replacementTopicId);
                        await fs.ensureDir(replacementTopicHistoryDir);
                        const historyPath = path.join(replacementTopicHistoryDir, 'history.json');
                        if (!await fs.pathExists(historyPath)) await fs.writeJson(historyPath, [], { spaces: 2 });
                    }
                    const topicDataDir = path.join(USER_DATA_DIR, agentId, 'topics', topicIdToDelete);
                    await historyMutationQueue.run(
                        { itemId: agentId, itemType: 'agent', topicId: topicIdToDelete },
                        () => fs.remove(topicDataDir)
                    );
                    historyMutationQueue.invalidateCache({ itemId: agentId, itemType: 'agent', topicId: topicIdToDelete });
                    historyMutationQueue.topicDeleted?.({ itemId: agentId, itemType: 'agent', topicId: topicIdToDelete });
                } });
                const topicBackupPath = path.join(AGENT_DIR, agentId, 'config.topic.backup.json');
                if (await fs.pathExists(topicBackupPath)) {
                    try {
                        const topicBackup = await fs.readJson(topicBackupPath);
                        if (topicBackup && Array.isArray(topicBackup.topics)) {
                            const nextTopics = topicBackup.topics.filter(topic => topic && topic.id !== topicIdToDelete);
                            if (nextTopics.length !== topicBackup.topics.length) {
                                topicBackup.topics = nextTopics;
                                await fs.writeJson(topicBackupPath, topicBackup, { spaces: 2 });
                            }
                        }
                    } catch (backupErr) {
                        console.warn('[delete-topic] Failed to prune config.topic.backup.json:', backupErr);
                    }
                }
                await clearTrajectoryOf({ agentId, topicId: topicIdToDelete });
                await removeSideChatChildrenOfParent({ USER_DATA_DIR, agentId, parentTopicId: topicIdToDelete })
                    .catch(err => console.warn('[delete-topic] Failed to remove side chats:', err));

                return { success: true, remainingTopics };
            } else {
                console.error(`AgentConfigManager not available, cannot safely delete topic for agent ${agentId}`);
                return { error: 'AgentConfigManager 未初始化，无法安全删除话题。' };
            }
        } catch (error) {
            console.error(`删除Agent ${agentId} 的话题 ${topicIdToDelete} 失败:`, error);
            return {
                success: false,
                ...(error?.code ? { code: error.code } : {}),
                error: error.message
            };
        }
    });

    ipcMain.handle('handle-file-paste', async (event, agentId, topicId, fileData) => {
        if (!topicId) return { error: "处理文件粘贴失败: topicId 未提供。" };
        try {
            let storedFileObject;
            if (fileData.type === 'path') {
                const originalFileName = path.basename(fileData.path);
                const ext = path.extname(fileData.path).toLowerCase();
                let fileTypeHint = 'application/octet-stream';
                if (['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(ext)) {
                    let mimeExt = ext.substring(1);
                    if (mimeExt === 'jpg') mimeExt = 'jpeg';
                    fileTypeHint = `image/${mimeExt}`;
                } else if (['.mp3', '.wav', '.ogg', '.flac', '.aac', '.aiff'].includes(ext)) {
                    const mimeExt = ext.substring(1);
                    fileTypeHint = `audio/${mimeExt === 'mp3' ? 'mpeg' : mimeExt}`;
                } else if (['.mp4', '.webm'].includes(ext)) {
                    fileTypeHint = `video/${ext.substring(1)}`;
                }

                const fileManager = require('../fileManager');
                storedFileObject = await tryCreateWorkspaceLiveReference(fileData.path, originalFileName, fileTypeHint)
                    || await fileManager.storeFile(fileData.path, originalFileName, agentId, topicId, fileTypeHint);
            } else if (fileData.type === 'base64') {
                const fileManager = require('../fileManager');
                const originalFileName = `pasted_image_${Date.now()}.${fileData.extension || 'png'}`;
                const buffer = Buffer.from(fileData.data, 'base64');
                const fileTypeHint = `image/${fileData.extension || 'png'}`;
                storedFileObject = await fileManager.storeFile(buffer, originalFileName, agentId, topicId, fileTypeHint);
            } else {
                throw new Error('不支持的文件粘贴类型');
            }
            return { success: true, attachment: storedFileObject };
        } catch (error) {
            console.error('处理粘贴文件失败:', error);
            return { error: error.message };
        }
    });

    ipcMain.handle('select-files-to-send', async (event, agentId, topicId, options = {}) => {
        if (!agentId || !topicId) {
            console.error('[Main - select-files-to-send] Agent ID or Topic ID not provided.');
            return { error: "Agent ID and Topic ID are required to select files." };
        }
        const linkMode = options?.linkMode === 'source' ? 'source' : 'default';

        const listenerWasActive = context.getSelectionListenerStatus();
        if (listenerWasActive) {
            context.stopSelectionListener();
            console.log('[Main] Temporarily stopped selection listener for file dialog.');
        }

        let defaultPath = null;
        try {
            defaultPath = await resolveRememberedAttachmentDirectory(settingsManager);
        } catch (error) {
            console.warn('[Main - select-files-to-send] Failed to read remembered attachment directory:', error.message);
        }

        let result;
        try {
            const ownerWindow = BrowserWindow.fromWebContents(event.sender) || mainWindow;
            result = await dialog.showOpenDialog(ownerWindow, {
                title: linkMode === 'source'
                    ? '选择以源文件实时链路引用的文件（文本/代码免复制直连源文件）'
                    : '选择要发送的文件',
                properties: ['openFile', 'multiSelections'],
                ...(defaultPath ? { defaultPath } : {})
            });
        } finally {
            if (listenerWasActive) {
                context.startSelectionListener();
                console.log('[Main] Restarted selection listener after file dialog.');
            }
        }

        if (!result.canceled && result.filePaths.length > 0) {
            try {
                await rememberAttachmentDirectory(settingsManager, result.filePaths[0]);
            } catch (error) {
                // Directory memory is a convenience feature; selected attachments
                // must remain usable when settings persistence is temporarily unavailable.
                console.warn('[Main - select-files-to-send] Failed to remember attachment directory:', error.message);
            }

            const storedFilesInfo = [];
            const oversizeCandidates = [];
            for (const filePath of result.filePaths) {
                try {
                    const outcome = await processLocalPathAttachment({
                        rawPath: filePath,
                        displayName: path.basename(filePath),
                        agentId,
                        topicId,
                        linkMode,
                        allowOversize: false,
                        interactiveOversize: true,
                    });
                    if (outcome.kind === 'attachment') {
                        storedFilesInfo.push(outcome.attachment);
                    } else if (outcome.kind === 'oversize') {
                        oversizeCandidates.push(outcome.candidate);
                    } else {
                        storedFilesInfo.push({ name: outcome.name || path.basename(filePath), error: outcome.error });
                    }
                } catch (error) {
                    console.error(`[Main - select-files-to-send] Error storing file ${filePath}:`, error);
                    storedFilesInfo.push({ name: path.basename(filePath), error: error.message });
                }
            }
            return {
                success: true,
                attachments: storedFilesInfo,
                ...(oversizeCandidates.length > 0 ? { oversizeCandidates } : {}),
            };
        }
        return { success: false, attachments: [] };
    });

    ipcMain.handle('resolve-source-links', async (_event, agentId, topicId, rawPaths, options = {}) => {
        if (!agentId || !topicId) {
            return { success: false, error: '缺少会话或话题标识，无法建立源文件引用。', attachments: [], errors: [], oversizeCandidates: [] };
        }
        if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
            return { success: true, attachments: [], errors: [], oversizeCandidates: [] };
        }
        const linkMode = options?.linkMode === 'default' ? 'default' : 'source';
        const allowOversize = options?.allowOversize === true;
        const interactiveOversize = options?.interactiveOversize !== false && !allowOversize;
        const itemType = options?.itemType === 'group' ? 'group' : 'agent';
        const baseDir = await resolveConversationBaseDir(itemType, agentId);

        const attachments = [];
        const oversizeCandidates = [];
        const errors = [];

        for (const rawPath of rawPaths) {
            try {
                const outcome = await processLocalPathAttachment({
                    rawPath,
                    agentId,
                    topicId,
                    linkMode,
                    allowOversize,
                    interactiveOversize,
                    baseDir,
                });
                if (outcome.kind === 'attachment') {
                    attachments.push(outcome.attachment);
                } else if (outcome.kind === 'oversize') {
                    oversizeCandidates.push(outcome.candidate);
                } else {
                    errors.push({ path: outcome.path || String(rawPath), name: outcome.name, error: outcome.error, code: outcome.code });
                }
            } catch (error) {
                errors.push({ path: String(rawPath), error: error.message || String(error) });
            }
        }

        return {
            success: errors.length === 0,
            attachments,
            oversizeCandidates,
            errors,
        };
    });

    ipcMain.handle('handle-text-paste-as-file', async (event, agentId, topicId, textContent) => {
        if (!agentId || !topicId) return { error: "处理长文本粘贴失败: agentId 或 topicId 未提供。" };
        if (typeof textContent !== 'string') return { error: "处理长文本粘贴失败: 无效的文本内容。" };

        try {
            const originalFileName = `pasted_text_${Date.now()}.txt`;
            const buffer = Buffer.from(textContent, 'utf8');
            const fileManager = require('../fileManager');
            const storedFileObject = await fileManager.storeFile(buffer, originalFileName, agentId, topicId, 'text/plain');
            return { success: true, attachment: storedFileObject };
        } catch (error) {
            console.error('[Main - handle-text-paste-as-file] 长文本转存为文件失败:', error);
            return { error: `长文本转存为文件失败: ${error.message}` };
        }
    });

    ipcMain.handle('handle-file-drop', async (event, agentId, topicId, droppedFilesData) => {
        if (!agentId || !topicId) return { error: "处理文件拖放失败: agentId 或 topicId 未提供。" };
        if (!Array.isArray(droppedFilesData) || droppedFilesData.length === 0) return { error: "处理文件拖放失败: 未提供文件数据。" };

        const storedFilesInfo = [];
        for (const fileData of droppedFilesData) {
            try {
                // Check if we have a path or data. One of them must exist.
                if (!fileData.data && !fileData.path) {
                    console.warn('[Main - handle-file-drop] Skipping a dropped file due to missing data and path. fileData:', JSON.stringify(fileData));
                    storedFilesInfo.push({ name: fileData.name || '未知文件', error: '文件内容或路径缺失' });
                    continue;
                }

                let fileSource;
                if (fileData.path) {
                    // If path is provided, use it as the source.
                    fileSource = fileData.path;
                } else {
                    // Otherwise, use the buffer from data.
                    fileSource = Buffer.isBuffer(fileData.data) ? fileData.data : Buffer.from(fileData.data);
                }

                let fileTypeHint = fileData.type;
                const fileExtension = path.extname(fileData.name).toLowerCase();

                // If file type is generic, try to guess from extension.
                if (fileTypeHint === 'application/octet-stream' || !fileTypeHint) {
                    if (['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(fileExtension)) {
                        fileTypeHint = `image/${fileExtension.substring(1).replace('jpg', 'jpeg')}`;
                    } else if (['.mp3', '.wav', '.ogg', '.flac', '.aac', '.aiff'].includes(fileExtension)) {
                        const mimeExt = fileExtension.substring(1);
                        fileTypeHint = `audio/${mimeExt === 'mp3' ? 'mpeg' : mimeExt}`;
                    } else if (['.mp4', '.webm'].includes(fileExtension)) {
                        fileTypeHint = `video/${fileExtension.substring(1)}`;
                    } else if (['.md', '.txt'].includes(fileExtension)) {
                        fileTypeHint = 'text/plain';
                    }
                }

                const fileManager = require('../fileManager');

                // 显式源文件实时链路（如拖拽透传 linkMode:'source'）或工作区文件识别：
                if (typeof fileData.path === 'string' && fileData.linkMode === 'source') {
                    const outcome = await processLocalPathAttachment({
                        rawPath: fileData.path,
                        displayName: fileData.name,
                        fileTypeHint,
                        agentId,
                        topicId,
                        linkMode: 'source',
                        allowOversize: fileData.allowOversize === true,
                        interactiveOversize: fileData.checkOversize === true,
                    });
                    if (outcome.kind === 'attachment') {
                        storedFilesInfo.push({ success: true, attachment: outcome.attachment, name: fileData.name });
                    } else if (outcome.kind === 'oversize') {
                        storedFilesInfo.push({ success: false, oversizeCandidate: outcome.candidate, name: fileData.name });
                    } else {
                        storedFilesInfo.push({ name: fileData.name || outcome.name, error: outcome.error });
                    }
                    continue;
                }

                // 工作区文件（@工作区 / 拖拽 / 分享）：识别为真实路径实时引用；交互态拖拽支持 >1MB 勾选弹窗。
                if (typeof fileData.path === 'string') {
                    try {
                        const workspaceRef = await tryCreateWorkspaceLiveReference(fileData.path, fileData.name, fileTypeHint, {
                            allowOversize: fileData.allowOversize === true,
                            interactiveOversize: fileData.checkOversize === true,
                        });
                        if (workspaceRef) {
                            storedFilesInfo.push({ success: true, attachment: workspaceRef, name: fileData.name });
                            continue;
                        }
                    } catch (wsError) {
                        if (wsError?.code === 'LIVE_REFERENCE_OVERSIZE' && fileData.checkOversize === true) {
                            storedFilesInfo.push({
                                success: false,
                                name: fileData.name,
                                oversizeCandidate: {
                                    path: wsError.filePath || fileData.path,
                                    name: fileData.name || path.basename(fileData.path),
                                    size: wsError.fileSize || fileData.size || 0,
                                    hardCapExceeded: (wsError.fileSize || 0) > fileManager.MAX_OVERSIZE_LIVE_BYTES,
                                    linkMode: 'default',
                                },
                            });
                            continue;
                        }
                    }
                }

                // @笔记：以实时引用方式附加真实笔记文件，不复制到 attachments 目录。
                // AI 拿到的是笔记区真实路径，可直接修改；用户更新笔记后上下文也会同步。
                if (fileData.liveReference === true
                    && typeof fileData.path === 'string'
                    && fileManager.isLiveReferenceCandidate(fileData.path)) {
                    try {
                        const liveRef = await fileManager.createLiveFileReference(fileData.path, fileData.name, fileTypeHint || 'text/plain');
                        console.log(`[Main - handle-file-drop] Attached live note reference: ${liveRef.internalPath}`);
                        storedFilesInfo.push({ success: true, attachment: liveRef, name: fileData.name });
                        continue;
                    } catch (liveError) {
                        console.warn(`[Main - handle-file-drop] Live reference failed for ${fileData.path}, falling back to copy:`, liveError.message);
                    }
                }

                console.log(`[Main - handle-file-drop] Attempting to store dropped file: ${fileData.name} (Type: ${fileTypeHint}) for Agent: ${agentId}, Topic: ${topicId}`);

                const storedFile = await fileManager.storeFile(fileSource, fileData.name, agentId, topicId, fileTypeHint);
                storedFilesInfo.push({ success: true, attachment: storedFile, name: fileData.name });

            } catch (error) {
                console.error(`[Main - handle-file-drop] Error storing dropped file ${fileData.name || 'unknown'}:`, error);
                console.error(`[Main - handle-file-drop] Full error details:`, error.stack);
                storedFilesInfo.push({ name: fileData.name || '未知文件', error: error.message });
            }
        }
        return storedFilesInfo;
    });

    ipcMain.handle('save-pasted-image-to-file', async (event, imageData, noteId) => {
        if (!imageData || !imageData.data || !imageData.extension) return { success: false, error: 'Invalid image data provided.' };
        if (!noteId) return { success: false, error: 'Note ID is required to save image.' };

        try {
            const buffer = Buffer.from(imageData.data, 'base64');
            const fileManager = require('../fileManager');
            const storedFileObject = await fileManager.storeFile(
                buffer,
                `pasted_image_${Date.now()}.${imageData.extension}`,
                NOTES_AGENT_ID,
                noteId,
                `image/${imageData.extension === 'jpg' ? 'jpeg' : imageData.extension}`
            );
            return { success: true, attachment: storedFileObject };
        } catch (error) {
            console.error('[Main Process] Error saving pasted image for note:', error);
            return { success: false, error: error.message };
        }
    });
    ipcMain.handle('get-original-message-content', async (event, itemId, itemType, topicId, messageId) => {
        if (!itemId || !itemType || !topicId || !messageId) {
            return { success: false, error: '无效的参数' };
        }

        try {
            let historyFile;
            if (itemType === 'agent') {
                historyFile = path.join(USER_DATA_DIR, itemId, 'topics', topicId, 'history.json');
            } else if (itemType === 'group') {
                historyFile = path.join(USER_DATA_DIR, itemId, 'topics', topicId, 'history.json');
            } else {
                return { success: false, error: '不支持的项目类型' };
            }

            if (await fs.pathExists(historyFile)) {
                const history = await fs.readJson(historyFile);
                const message = history.find(m => m.id === messageId);
                if (message) {
                    return {
                        success: true,
                        content: message.content,
                        ...(message.role === 'assistant' && Array.isArray(message.assistantSegments)
                            ? { assistantSegments: message.assistantSegments } : {}),
                    };
                } else {
                    return { success: false, error: '在历史记录中未找到该消息' };
                }
            } else {
                return { success: false, error: '聊天历史文件不存在' };
            }
        } catch (error) {
            console.error(`获取原始消息内容失败 (itemId: ${itemId}, topicId: ${topicId}, messageId: ${messageId}):`, error);
            return { success: false, error: error.message };
        }
    });

    const sendToVCP = async (event, vcpUrl, vcpApiKey, messages, modelConfig, messageId, isGroupCall = false, context = null, document = undefined) => {
        console.log(`[Main - sendToVCP] ***** sendToVCP HANDLER EXECUTED for messageId: ${messageId}, isGroupCall: ${isGroupCall} *****`, context);
        const streamChannel = 'vcp-stream-event'; // Use a single, unified channel for all stream events.
        const streamOperationId = `${messageId}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 10)}`;

        let handoff = null;
        let claim = null; // 话题占用的派发凭据；请求结束时交还
        let streamTask = null;
        let streamTaskDetached = false;
        let lane = null;
        let coreShadow = null; // Rust 数据面的影子比对，不影响回复
        let windowFacts = null; // 不归 Main 通道的回复，由窗口自己判断安全点
        let relayTimer;
        let sentTerminal = false;
        const laneReady = modelConfig?.stream === true && !isGroupCall
            && agentConfigManager?.readAgentConfig && historyMutationQueue?.readCached;
        const entry = laneReady ? hostEntry(event.sender, context) : null;
        const managed = Boolean(entry) || (laneReady && isMainWindow(event.sender)
            && context?.agentId && context.topicId && !context.groupId && !context.isGroupMessage
            && !/^(?:sidechat_|voicechat_|assistant_chat$)/.test(context.topicId)
            && contextService?.queuePreview);
        const deliver = packet => {
            if (streamTask?.controller.signal.aborted || event.sender.isDestroyed()) return;
            try { event.sender.send(streamChannel, packet); }
            catch (error) { console.warn('[ChatStream] delivery failed', error); }
        };
        // 归宿主的请求：终稿只由宿主提交，窗口消失不取消。返回交给窗口的终态包。
        const finishHosted = (payload, options) => {
            const op = streamTask;
            if (op.terminal) return op.terminal;
            if (op.stopRequested && payload.type === 'end') payload = { ...payload, cancelled: true, finish_reason: 'cancelled' };
            sentTerminal = true;
            clearTimeout(relayTimer);
            let packet = lane?.finish(payload);
            if (!packet) {
                const cancelled = payload.cancelled === true;
                packet = { ...payload, mainLane: true, streamOperationId, terminalMessage: {
                    id: messageId, role: 'assistant', agentId: context.agentId, topicId: context.topicId, name: context.agentName,
                    admissionToken: context.admissionToken, timestamp: op.since, isThinking: false,
                    content: cancelled ? '用户已中止消息' : `[系统错误] ${payload.error}`, finishReason: cancelled ? 'cancelled' : 'failed',
                } };
            }
            Object.assign(packet.terminalMessage, { avatarUrl: context.avatarUrl, avatarColor: context.avatarColor });
            streamHost.finish(op, packet, options);
            return packet;
        };
        let bodyIdle;
        let observeSleep;
        let trajectoryCall = null; // 侧栏「调用轨迹」的记录句柄；记录器自己吞掉一切异常
        const replyStartedAt = Date.now();
        let received = null; // 由窗口保存的回复另攒一份正文和工具分段，只在退出时用
        /** 由主进程替窗口写的一份；没收到内容时为空。 */
        const ownReply = (message, finishReason) => {
            const { assistantSegments, ...fields } = message ?? { content: received.text, ...received.fields() };
            if (!received.text.trim() && !assistantSegments) return null;
            return { scope: { itemType: 'agent', itemId: context.agentId, topicId: context.topicId }, message: {
                id: messageId, role: 'assistant', agentId: context.agentId, topicId: context.topicId, name: context.agentName,
                timestamp: replyStartedAt, isThinking: false, finishReason, ...fields,
                ...(assistantSegments ? { assistantSegments } : {}), avatarUrl: context.avatarUrl, avatarColor: context.avatarColor,
            } };
        };
        const windowReply = {
            /** 停下并返回已生成的部分；已经结束或没收到内容时为空。 */
            stop() {
                if (sentTerminal || streamTask.controller.signal.aborted) return null;
                sentTerminal = true;
                clearTimeout(relayTimer);
                const reply = ownReply(lane?.finish({ type: 'end', cancelled: true, messageId, context }).terminalMessage, 'cancelled');
                streamTask.controller.abort('app-quit');
                return reply;
            },
            /** 正常结束：窗口随后保存。存上之前主进程留一份，这时退出或关机也不丢。 */
            ended(message) {
                if (!windowReplies.delete(windowReply)) return;
                const reply = ownReply(message, 'completed');
                if (reply) historyMutationQueue?.hold?.(reply.scope, reply.message, { temporary: true });
            },
        };
        const finishStreamTask = () => {
            windowReplies.delete(windowReply);
            clearTimeout(relayTimer);
            bodyIdle?.close();
            handoff?.finish();
            if (activeHandoffs.get(messageId)?.handle === handoff) activeHandoffs.delete(messageId);
            claim?.end();
            if (!streamTask) return;
            if (streamTask.hosted) finishHosted({ type: 'error', error: '流式请求未能完成', messageId, context });
            lane?.close();
            coreShadow?.close();
            if (streamTask.finish) streamTask.finish();
            else vcpStreamTasks.finish(event.sender, messageId);
            streamTask = null;
        };
        const sendStreamPayload = (payload, size = 0) => {
            if (sentTerminal) return false;
            const aborted = streamTask?.controller.signal.aborted === true;
            // 挂钩的功能只看事件不看窗口；用户中止时把收尾当作正常结束。
            if (!isGroupCall && !(aborted && payload.type === 'data')) {
                hostHooks.emit('chat:stream-payload', aborted ? { ...payload, type: 'end', aborted: true } : payload);
            }
            if (streamTask?.hosted) {
                if (streamTask.terminal) return false;
                if (payload.type !== 'data') finishHosted(payload);
                else {
                    if (Object.hasOwn(payload.chunk ?? {}, 'vcp_fc_preview')) streamHost.preview(streamTask, payload.chunk.vcp_fc_preview);
                    lane.write(payload.chunk, size);
                }
                return true;
            }
            if (aborted || event.sender.isDestroyed()) return false;
            try {
                if (lane && payload.type === 'data') lane.write(payload.chunk, size);
                else if (lane && (payload.type === 'end' || payload.type === 'error')) {
                    sentTerminal = true;
                    clearTimeout(relayTimer);
                    const packet = lane.finish(payload);
                    if (payload.type === 'end') windowReply.ended(packet.terminalMessage);
                    deliver(packet);
                }
                else {
                    if (payload.type === 'end') windowReply.ended();
                    event.sender.send(streamChannel, { ...payload, streamOperationId, ...windowFacts });
                }
                return true;
            } catch (error) {
                console.warn(`[Main - sendToVCP] Dropped stream event for ${messageId}:`, error.message);
                return false;
            }
        };

        // 🔧 数据验证和规范化
        try {
            // 不经准入的入口没有占用可核对，直接认文档。
            if (entry?.survives && !entry.admitted && !streamHost.isCurrent(event.sender, document)) {
                return { streamError: true, aborted: true, error: '窗口已刷新，请求未发出' };
            }
            if (context?.admissionToken && contextService?.claimDispatch) {
                claim = contextService.claimDispatch(context.admissionToken, event.sender, document);
                if (!claim) return { streamError: true, aborted: true, error: '话题占用已失效，请求未发出' };
            }
            if (modelConfig?.stream === true) {
                if (entry) {
                    streamTask = streamHost.begin(event.sender, messageId, streamOperationId, context, entry);
                    streamTask.transport = { vcpServerUrl: vcpUrl, vcpApiKey };
                    const op = streamTask;
                    op.questionId = claim?.questionId ?? null;
                    claim?.toHost();
                    const cancelled = { type: 'end', cancelled: true, messageId, context };
                    op.stopSnapshot = () => finishHosted(cancelled, { silent: true });
                    op.stopAndTell = () => finishHosted({ ...cancelled, finish_reason: 'cancelled' }); // 不是窗口自己停的，终态照常发给它
                    // 接回后侧聊界面收不到事件，已生成的正文没有窗口替它存，由宿主写。
                    op.stop = () => finishHosted(cancelled, { silent: true, defer: !op.published && !op.handedOver });
                } else if (managed) {
                    requestLanes ??= require('../services/chatStreamLane').createRequestLanes();
                    streamTask = requestLanes.begin(event.sender, messageId, streamOperationId, context);
                    streamTask.transport = { vcpServerUrl: vcpUrl, vcpApiKey };
                } else streamTask = vcpStreamTasks.begin(event.sender, messageId, 'chat:stream', {
                    cancelOnNavigation: true,
                });
                if (!entry && !isGroupCall && context?.agentId && context.topicId && !context.groupId && !context.isGroupMessage
                    && !/^(?:voicechat_|assistant_chat$)/.test(context.topicId)) {
                    received = createGroupStreamHistory();
                    windowReplies.add(windowReply);
                }
            }
            // 确保messages数组中的content都是正确的格式
            messages = messages.map(msg => {
                if (!msg || typeof msg !== 'object') {
                    console.error('[Main - sendToVCP] Invalid message object:', msg);
                    return { role: 'system', content: '[Invalid message]' };
                }

                let processedContent = msg.content;

                // 如果content是对象，尝试提取text字段或转为JSON字符串
                if (msg.content && typeof msg.content === 'object') {
                    if (msg.content.text) {
                        processedContent = String(msg.content.text);
                    } else if (Array.isArray(msg.content)) {
                        // 如果是仅包含一个文本部分的多模态消息，则将其简化为纯字符串，保持兼容
                        if (msg.content.length === 1 && msg.content[0].type === 'text' && typeof msg.content[0].text === 'string') {
                            processedContent = msg.content[0].text;
                        } else {
                            // 保持多模态数组原样
                            processedContent = msg.content;
                        }
                    } else {
                        // 否则转为JSON字符串
                        console.warn('[Main - sendToVCP] Message content is object without text field, stringifying:', msg.content);
                        processedContent = JSON.stringify(msg.content);
                    }
                }

                // 强制转换为字符串（除非是多模态数组）
                if (processedContent && !Array.isArray(processedContent) && typeof processedContent !== 'string') {
                    processedContent = String(processedContent);
                }

                // 🛡️ 严格脱敏：只返回由 OpenAI/Gemini/Anthropic 等 API 规范定义的合法字段
                // 剔除 attachments, isThinking 等非标私有元数据，防止泄露给模型
                const sanitizedMsg = {
                    role: msg.role,
                    content: processedContent
                };
                if (msg.name) sanitizedMsg.name = msg.name;
                if (msg.tool_calls) sanitizedMsg.tool_calls = msg.tool_calls;
                if (msg.tool_call_id) sanitizedMsg.tool_call_id = msg.tool_call_id;
                // 内部元数据仅用于最终请求体生成 vcpchatExtensions，不会进入 messages[]。
                if (msg.__vcpchatTimestampMeta) sanitizedMsg.__vcpchatTimestampMeta = msg.__vcpchatTimestampMeta;

                if (msg.role === 'user' && msg.__vcpContextCheckpoint === true) sanitizedMsg.__vcpContextCheckpoint = true;

                return sanitizedMsg;
            });
        } catch (validationError) {
            finishStreamTask();
            console.error('[Main - sendToVCP] Error validating messages:', validationError);
            return { error: `消息格式验证失败: ${validationError.message}` };
        }

        // 单聊请求：挂钩的功能可以追加系统提示（例如情绪标记协议），并得知请求开始。
        if (!isGroupCall && context?.agentId) {
            messages = hostHooks.pipe('chat:request-messages', messages, context);
            hostHooks.emit('chat:request-start', messageId, context);
        }

        let settings = {};
        try {
            const settingsPath = path.join(APP_DATA_ROOT_IN_PROJECT, 'settings.json');
            if (await fs.pathExists(settingsPath)) {
                settings = await fs.readJson(settingsPath);
            }

        } catch (e) {
            console.error(`[Main - sendToVCP] Error reading settings: ${e.message}. Using the standard chat route.`);
        }
        const coreMode = managed && modelConfig?.stream === true ? (loadedStreamCore ??= require('../services/chatStreamCore')).resolveMode(settings) : 'js';
        const streamCore = coreMode === 'js' ? null : loadedStreamCore.streamCore();
        streamCore?.ensure(); // 首次用到才启动，响应头到达时通常已就绪
        if (settings.chatWindowStreamFacts !== false) {
            windowFacts = { streamFacts: true };
            if (entry && !entry.durable) streamTask.windowFacts = windowFacts;
        }

        try {
            const finalVcpUrl = vcpChatUrl(vcpUrl, settings.enableVcpToolInjection);
            // --- Agent Music Control Injection ---
            if (getMusicState) {
                try {
                    const { musicWindow, currentSongInfo } = getMusicState();
                    const topParts = [];
                    const bottomParts = [];

                    // 1. 音乐标签右键可关闭当前曲目信息，不影响 Agent 点歌权限。
                    if (settings.musicInfoInjectionEnabled !== false && currentSongInfo) {
                        bottomParts.push(`[当前播放音乐：${currentSongInfo.title} - ${currentSongInfo.artist} (${currentSongInfo.album || '未知专辑'})]`);
                    }

                    // 2. 如果启用了音乐控制，则注入播放列表和控制器
                    if (settings.agentMusicControl) {
                        // 2a. 构建播放列表信息 (注入到顶部)
                        // 曲库没变就用上次的结果；几千首时整份列表会占掉几万 token，超出部分截断并说明。
                        const { playlistPrompt } = require('../musicPlaylistPrompt');
                        const playlistText = await playlistPrompt(path.join(APP_DATA_ROOT_IN_PROJECT, 'songlist.json'));
                        if (playlistText) topParts.push(playlistText);

                        // 2b. 注入插件权限
                        bottomParts.push(`点歌台{{VCPMusicController}}`);
                    }

                    // 3. 组合并注入到消息数组
                    if (topParts.length > 0 || bottomParts.length > 0) {
                        let systemMsgIndex = messages.findIndex(m => m.role === 'system');
                        let originalContent = '';

                        if (systemMsgIndex !== -1) {
                            originalContent = messages[systemMsgIndex].content;
                        } else {
                            messages.unshift({ role: 'system', content: '' });
                            systemMsgIndex = 0;
                        }

                        const finalParts = [];
                        if (topParts.length > 0) finalParts.push(topParts.join('\n'));
                        if (originalContent) finalParts.push(originalContent);
                        if (bottomParts.length > 0) finalParts.push(bottomParts.join('\n'));

                        messages[systemMsgIndex].content = finalParts.join('\n\n').trim();
                    }
                } catch (e) {
                    console.error('[Agent Music Control] Failed to inject music info:', e);
                }
            }

            // --- VCP Thought Chain Stripping ---
            try {
                // 默认不注入元思考链，除非明确开启
                if (settings.enableThoughtChainInjection !== true) {
                    messages = messages.map(msg => {
                        if (msg.__vcpContextCheckpoint === true) return msg;
                        if (typeof msg.content === 'string') {
                            return { ...msg, content: contextSanitizer.stripThoughtChains(msg.content) };
                        } else if (Array.isArray(msg.content)) {
                            return {
                                ...msg,
                                content: msg.content.map(part => {
                                    if (part.type === 'text' && typeof part.text === 'string') {
                                        return { ...part, text: contextSanitizer.stripThoughtChains(part.text) };
                                    }
                                    return part;
                                })
                            };
                        }
                        return msg;
                    });
                    console.log(`[ThoughtChain] Thought chains stripped from context`);
                }
            } catch (e) {
                console.error('[ThoughtChain] Failed to strip thought chains:', e);
            }
            // --- VCP Hidden Tool Results Stripping ---
            try {
                messages = messages.map(msg => {
                    if (msg.__vcpContextCheckpoint === true) return msg;
                    if (typeof msg.content === 'string') {
                        return { ...msg, content: contextSanitizer.stripHiddenToolResults(msg.content) };
                    } else if (Array.isArray(msg.content)) {
                        return {
                            ...msg,
                            content: msg.content.map(part => {
                                if (part.type === 'text' && typeof part.text === 'string') {
                                    return { ...part, text: contextSanitizer.stripHiddenToolResults(part.text) };
                                }
                                return part;
                            })
                        };
                    }
                    return msg;
                });
            } catch (e) {
                console.error('[HiddenToolResult] Failed to strip hidden tool results:', e);
            }

            // --- Context Sanitizer Integration ---
            try {
                if (settings.enableContextSanitizer === true) {
                    const sanitizerDepth = settings.contextSanitizerDepth !== undefined ? settings.contextSanitizerDepth : 2;
                    console.log(`[Context Sanitizer] Enabled with depth: ${sanitizerDepth}`);

                    // 只处理非系统消息（排除 system role）
                    const systemMessages = messages.filter(m => m.role === 'system');
                    const nonSystemMessages = messages.filter(m => m.role !== 'system');

                    // 对非系统消息应用净化
                    const sanitizedNonSystemMessages = contextSanitizer.sanitizeMessages(
                        nonSystemMessages,
                        sanitizerDepth,
                        settings.enableThoughtChainInjection === true
                    );

                    // 重新组合消息数组（保持系统消息在最前面）
                    messages = [...systemMessages, ...sanitizedNonSystemMessages.map((message, index) => {
                        const original = nonSystemMessages[index];
                        if (original?.__vcpContextCheckpoint === true) {
                            return original;
                        }
                        if (
                            original?.__vcpchatTimestampMeta
                            && message
                            && typeof message === 'object'
                            && !message.__vcpchatTimestampMeta
                        ) {
                            return { ...message, __vcpchatTimestampMeta: original.__vcpchatTimestampMeta };
                        }
                        return message;
                    })];

                    console.log(`[Context Sanitizer] Messages processed successfully`);
                }
            } catch (sanitizerError) {
                console.error('[Context Sanitizer] Error during sanitization, proceeding with original messages:', sanitizerError);
                // 出错时继续使用原始消息，不影响正常流程
            }
            // --- End of Context Sanitizer Integration ---

            modelConfig = omitUnsetOptionalModelParams(modelConfig);

            console.log(`发送到VCP服务器: ${finalVcpUrl} for messageId: ${messageId}`);
            console.log('VCP API Key:', vcpApiKey ? '已设置' : '未设置');
            console.log('模型配置:', modelConfig);
            if (context) console.log('上下文:', context);

            const vcpchatExtensions = buildVcpChatExtensionsFromMessages(messages, context, messageId, {
                allowPluginIntent: !isGroupCall
            });
            messages = stripInternalMessageMetadata(messages);

            // 🔧 在发送前验证请求体
            const requestBody = {
                messages: messages,
                ...modelConfig,
                stream: modelConfig.stream === true,
                requestId: messageId
            };
            if (vcpchatExtensions) {
                requestBody.vcpchatExtensions = vcpchatExtensions;
            }
            const projectHome = isGroupCall ? null : await readTopicProjectHome(context);
            if (projectHome) {
                requestBody.vcpchatExtensions = { schemaVersion: 1, ...requestBody.vcpchatExtensions, projectHome };
            }
            if (!isGroupCall && context?.agentId && (context.hostedNativeFc === true || typeof context.hostedNativeFc === 'string')) {
                applyHostedNativeFc(requestBody, context.hostedNativeFc);
            }
            // 同一个句柄也喂给助手的长期心情（modules/agentMood.js）：用户这句话现在算，回复结束时再算一次
            trajectoryCall = teeCall(beginTrajectoryCall({
                sessionKey: sessionKeyFromContext(context),
                requestId: messageId,
                source: sourceFromContext(context),
                model: modelConfig.model,
                params: modelConfig,
                messages
            }), observeAgentMood({ context, messages, messageId }));

            // 🔥 记录模型使用频率
            try {
                if (modelConfig && modelConfig.model) {
                    const modelUsageTracker = require('../modelUsageTracker');
                    await modelUsageTracker.recordModelUsage(modelConfig.model);
                }
            } catch (e) {
                console.error('[ModelUsage] Failed to record model usage:', e);
            }

            // 验证JSON可序列化性
            let serializedBody;
            try {
                serializedBody = JSON.stringify(requestBody);
                // 调试：记录前100个字符
                console.log('[Main - sendToVCP] Request body preview:', serializedBody.substring(0, 100) + '...');
            } catch (serializeError) {
                console.error('[Main - sendToVCP] Failed to serialize request body:', serializeError);
                console.error('[Main - sendToVCP] Problematic request body:', requestBody);
                trajectoryCall.finish({ error: serializeError });
                return { error: `请求体序列化失败: ${serializeError.message}` };
            }

            if (modelConfig.stream === true && !isGroupCall && context?.admissionToken
                && context.agentId && context.topicId
                && !/^sidechat_[0-9]+_[0-9a-f]+$/.test(context.topicId)) {
                handoff = handoffs.register({
                    requestId: messageId,
                    scope: { itemType: 'agent', itemId: context.agentId, topicId: context.topicId },
                    transport: { url: finalVcpUrl, apiKey: vcpApiKey },
                });
                activeHandoffs.set(messageId, { handle: handoff, sender: event.sender, managed: !!managed });
            }
            if (modelConfig.stream === true && !isGroupCall) {
                bodyIdle = createSleepStreamIdle();
                observeSleep = await createSleepStreamRequests(bodyIdle);
            }
            if (managed) {
                const [config, history] = await Promise.all([
                    agentConfigManager.readAgentConfig(context.agentId),
                    historyMutationQueue.readCached(streamTask.scope, { clone: false }),
                ]);
                streamTask.controller.signal.throwIfAborted();
                const owner = streamTask;
                const laneOptions = {
                    config, history, context, handoff, admission: contextService,
                    send: owner.hosted ? packet => streamHost.emit(owner, packet) : deliver,
                    enabled: settings.enableContextCompaction === true && (!entry || entry.admitted),
                    onDecision() {
                        if (sentTerminal || !streamTask || streamTask.controller.signal.aborted) return;
                        const task = streamTask;
                        // 接续要由窗口组装下一轮请求；没有窗口时不打断，让工具循环自己做完。
                        if (task.hosted && !task.sender) return false;
                        task.interrupted = true;
                        const settle = () => {
                            if (sentTerminal || task !== streamTask || task.controller.signal.aborted) return;
                            sendStreamPayload({ type: 'end', messageId, context });
                            task.controller.abort('tool-return-relay');
                        };
                        relayTimer = setTimeout(settle, 3000);
                        void Promise.resolve().then(() => {
                            if (task !== streamTask || sentTerminal || task.controller.signal.aborted) return;
                            return interruptVcpRequest(task.hosted ? { sender: task.sender } : event, { messageId, streamOperationId }, true);
                        })
                            .then(result => { if (!result?.success) settle(); }, settle);
                    },
                    facts: settings.mainChatStreamFacts !== false,
                    factsShadow: settings.mainChatStreamFactsShadow === true,
                };
                if (coreMode === 'rust') lane = require('../services/chatStreamCore/lane').createCoreLane(streamTask, laneOptions, streamCore);
                else {
                    const { createDataLane, measureLane } = require('../services/chatStreamLane');
                    if (streamCore?.ready) {
                        laneOptions.base = measureLane(streamTask, laneOptions);
                        coreShadow = require('../services/chatStreamCore/shadow').createCoreShadow({
                            core: streamCore, base: laneOptions.base, operationId: streamOperationId });
                        laneOptions.observe = coreShadow?.observe;
                    }
                    lane = createDataLane(streamTask, laneOptions);
                }
                if (owner.hosted) streamHost.connect(owner, lane.session);
                else streamTask.stopSnapshot = () => {
                    clearTimeout(relayTimer);
                    return lane.finish({ type: 'end', cancelled: true, messageId, context });
                };
            }
            const userSignal = streamTask?.controller.signal ?? event.backgroundSignal;
            const response = await fetch(finalVcpUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${vcpApiKey}`
                },
                body: serializedBody,
                signal: bodyIdle && userSignal ? AbortSignal.any([userSignal, bodyIdle.signal]) : bodyIdle?.signal ?? userSignal,
                ...(bodyIdle ? { dispatcher: getChatStreamDispatcher() } : {}),
            });
            bodyIdle?.touch();

            if (!response.ok) {
                const failure = await readChatHttpError(response);
                console.error('[Main - sendToVCP]', failure.error);
                trajectoryCall.finish({ error: { name: 'HTTPError', message: failure.error } });
                if (modelConfig.stream === true) {
                    sendStreamPayload({ type: 'error', ...failure, messageId, context });
                    return { streamError: true, ...failure };
                }
                if (!isGroupCall) hostHooks.emit('chat:stream-payload', { type: 'error', ...failure, messageId, context });
                return failure;
            }

            if (modelConfig.stream === true) {
                handoff?.setSupported(response.headers?.get?.('x-vcp-tool-loop-handoff') === '1');
                console.log(`VCP响应: 开始流式处理 for ${messageId} on channel ${streamChannel}`);
                const reader = response.body.getReader();
                const decoder = new TextDecoder();

                async function processStream(reader, decoder) {
                    let buffer = '';
                    let bodyReachedEOF = false;
                    // 上游在流里报告的用量（通常在该次调用的最后一个数据块）。服务端工具循环会把多次上游调用
                    // 的用量都转发过来，只取第一次：它的输入正好是这条回复之前的上下文，后续调用的输入里
                    // 已含本条回复的前半段和工具结果，再加上回复本身的估算会重复计数。
                    let firstUsageState = { usage: null, sealed: false };
                    let firstUsage = null;

                    const acceptChunk = (parsedChunk, size) => {
                        const responseError = chatResponseError(parsedChunk);
                        if (responseError) throw responseError;
                        const delta = parsedChunk.choices?.[0]?.delta;
                        const hasGen = Boolean(delta && (delta.content || delta.reasoning_content || delta.reasoning || (Array.isArray(delta.tool_calls) && delta.tool_calls.length)));
                        if (hasGen && firstUsageState.roundFinished && firstUsageState.usage) firstUsageState.sealed = true;
                        observeSleep?.(delta?.content);
                        trajectoryCall.chunk(parsedChunk);
                        firstUsageState = { ...firstUsageState, ...accumulateFirstRoundUsage(firstUsageState, parsedChunk?.usage) };
                        if (parsedChunk.choices?.[0]?.finish_reason) firstUsageState.roundFinished = true;
                        firstUsage = firstUsageState.usage;
                        received?.push(parsedChunk);
                        coreShadow?.chunk(parsedChunk);
                        const dataPayload = { type: 'data', chunk: parsedChunk, messageId: messageId, context };
                        sendStreamPayload(dataPayload, size);
                    };
                    const acceptBadChunk = (jsonData, e) => {
                        console.error(`解析VCP流数据块JSON失败 for messageId: ${messageId}:`, e, '原始数据:', jsonData);
                        const errorChunkPayload = { type: 'data', chunk: { raw: jsonData, error: 'json_parse_error' }, messageId: messageId, context };
                        sendStreamPayload(errorChunkPayload, jsonData.length * 3);
                    };
                    const endBody = () => {
                        trajectoryCall.finish();
                        sendStreamPayload({ type: 'end', messageId: messageId, context, ...(firstUsage ? { usage: firstUsage } : {}) });
                    };
                    /** 处理一行；遇到明确的结束标记返回 true。 */
                    const acceptLine = line => {
                        if (line.trim() === '' || !line.startsWith('data: ')) return false;
                        const jsonData = line.substring(5).trim();
                        if (jsonData === '[DONE]') {
                            console.log(`VCP流明确[DONE] for messageId: ${messageId}`);
                            endBody();
                            return true;
                        }
                        // 如果 jsonData 为空，则忽略该行，这可能是网络波动或心跳信号
                        if (jsonData === '') return false;
                        try {
                            acceptChunk(JSON.parse(jsonData), jsonData.length * 3);
                        } catch (e) {
                            if (e?.isChatResponseError) throw e;
                            acceptBadChunk(jsonData, e);
                        }
                        return false;
                    };

                    try {
                        // Rust 数据面：由通道读完响应体，内容合并后仍走上面的同一组处理。
                        if (lane?.pump) {
                            await lane.pump({
                                reader, onLine: acceptLine, onEnd: endBody,
                                onRead(done, value) {
                                    bodyReachedEOF = done;
                                    if (value) bodyIdle?.touch();
                                },
                                onChunk(chunk) {
                                    try { acceptChunk(chunk); } catch (e) {
                                        if (e?.isChatResponseError) throw e;
                                        acceptBadChunk('', e);
                                    }
                                },
                                onBad: jsonData => acceptBadChunk(jsonData, new SyntaxError('Unexpected token in JSON')),
                            });
                            return;
                        }
                        while (true) {
                            const { done, value } = await reader.read();
                            bodyReachedEOF = done;
                            if (value) {
                                bodyIdle?.touch();
                                buffer += decoder.decode(value, { stream: true });
                                coreShadow?.bytes(value);
                            }
                            if (done) coreShadow?.end();

                            const lines = buffer.split('\n');

                            // 如果流已结束，则处理所有行。否则，保留最后一行（可能不完整）。
                            buffer = done ? '' : lines.pop();

                            for (const line of lines) if (acceptLine(line)) return;

                            if (done) {
                                // 流因连接关闭而结束，而不是[DONE]消息。
                                // 缓冲区已被处理，现在发送最终的 'end' 信号。
                                console.log(`VCP流结束 for messageId: ${messageId}`);
                                endBody();
                                break; // 退出 while 循环
                            }
                        }
                    } catch (readError) {
                        const streamError = !userSignal?.aborted && bodyIdle?.signal.aborted ? bodyIdle.signal.reason : readError;
                        console.error(`VCP流读取错误 for messageId: ${messageId}:`, streamError);
                        trajectoryCall.finish({ error: streamError, aborted: streamError?.name === 'AbortError' || streamTask?.controller.signal.aborted === true });
                        const failure = streamError?.isChatResponseError
                            ? { error: streamError.message, status: streamError.status }
                            : describeChatRequestError(streamError, undefined, 'VCP流读取错误');
                        const streamErrPayload = { type: 'error', ...failure, messageId };
                        if (context) streamErrPayload.context = context;
                        sendStreamPayload(streamErrPayload);
                    } finally {
                        finishStreamTask();
                        if (!bodyReachedEOF) {
                            const reportCancelError = error => console.warn(
                                `[Main - sendToVCP] Failed to cancel stream reader for ${messageId}:`, error?.message || String(error)
                            );
                            try {
                                // Cancel closes the local body immediately. A pending
                                // remote cleanup must not retain the reader or block
                                // another task using this message ID.
                                void Promise.resolve(reader.cancel()).catch(reportCancelError);
                            } catch (cancelError) {
                                reportCancelError(cancelError);
                            }
                        }
                        try {
                            reader.releaseLock();
                            console.log(`ReadableStream's lock released for messageId: ${messageId}`);
                        } catch (releaseError) {
                            console.warn(`[Main - sendToVCP] Failed to release stream reader for ${messageId}:`, releaseError.message);
                        }
                    }
                }

                // IPC returns when streaming starts; the detached reader owns
                // terminal delivery and response cleanup.
                streamTaskDetached = true;
                processStream(reader, decoder).then(() => {
                    console.log(`[Main - sendToVCP] 流处理函数 processStream 已正常结束 for ${messageId}`);
                }).catch(err => {
                    console.error(`[Main - sendToVCP] processStream 内部抛出未捕获的错误 for ${messageId}:`, err);
                });

                return { streamingStarted: true };
            } else { // Non-streaming
                console.log('VCP响应: 非流式处理');
                const vcpResponse = await response.json();
                const responseError = chatResponseError(vcpResponse);
                if (responseError) throw responseError;
                trajectoryCall.finish({ response: vcpResponse });
                if (!isGroupCall) hostHooks.emit('chat:full-response', messageId, context, vcpResponse);
                // For non-streaming, wrap the response with the original context
                // so the renderer knows where to save the history.
                return { response: vcpResponse, context };
            }

        } catch (error) {
            console.error('VCP请求错误 (catch block):', error);
            const userAborted = streamTask?.controller.signal.aborted === true;
            const aborted = error?.name === 'AbortError' || userAborted;
            trajectoryCall?.finish({ error, aborted });
            const failure = error?.isChatResponseError
                ? { error: error.message, status: error.status }
                : describeChatRequestError(error, undefined, 'VCP请求错误');
            if (!isGroupCall && modelConfig.stream !== true) {
                hostHooks.emit('chat:stream-payload', { type: aborted ? 'end' : 'error', ...failure, messageId, context, aborted });
            }
            if (modelConfig.stream === true) {
                sendStreamPayload({ type: 'error', ...failure, messageId, context });
                return { streamError: true, ...failure, aborted: userAborted };
            }
            return { ...failure, aborted: userAborted };
        } finally {
            if (!streamTaskDetached) finishStreamTask();
        }
    };
    ipcMain.handle('send-to-vcp', (...args) => (quitting ? { streamError: true, aborted: true, error: '应用正在退出，请求未发出' } : sendToVCP(...args)));
    let stoppedReplies = null;
    const stopWindowReplies = () => {
        quitting = true;
        return stoppedReplies ??= [...windowReplies].map(reply => reply.stop()).filter(Boolean);
    };
    // 见 modules/services/quitReplies.js
    quitSource = {
        saveRepliesForQuit: () => streamHost?.saveForQuit(),
        partialReplies: () => [...stopWindowReplies(), ...(streamHost?.partialReplies() ?? [])],
    };


    ipcMain.handle('tool-loop:compression-ready', (event, messageId, needed) => {
        const reservation = activeHandoffs.get(messageId);
        if (!reservation || reservation.managed || reservation.sender !== event.sender) {
            return { success: false, code: 'STALE_REQUEST' };
        }
        if (typeof needed !== 'boolean') return { success: false, code: 'INVALID_DEMAND' };
        void reservation.handle.setCompression(needed);
        return { success: true };
    });

    const interruptVcpRequest = async (event, { messageId, closeLocal = false, streamOperationId, stopSnapshot = false }, relay = false) => {
        const task = findStreamTask(messageId);
        if ((streamOperationId && task?.operationId !== streamOperationId)
            || (task && (task.sender !== event.sender || task.controller.signal.aborted))
            || (stopSnapshot && (!streamOperationId || !task?.stopSnapshot))) {
            return { success: false, code: 'STALE_REQUEST' };
        }
        if (stopSnapshot) {
            const snapshot = task.stopSnapshot();
            void interruptVcpRequest(event, { messageId, streamOperationId, closeLocal: true });
            return { success: true, snapshot };
        }
        // 上游收到停止后按正常结束断流，收尾时据此记为已停止，而不是完整回复。
        if (task && !relay) task.stopRequested = true;
        const stopReader = reason => {
            if (task) {
                task.stop?.();
                task.controller.abort(reason);
            } else if (!findStreamTask(messageId)) vcpStreamTasks.cancel(event.sender, messageId, reason);
        };
        const reservation = activeHandoffs.get(messageId);
        if (reservation && (task?.hosted || reservation.sender === event.sender)) reservation.handle.seal();
        // 主聊天按停止时界面已在本地收尾，这里先关掉本窗口的 HTTP 读取，再通知后台。
        // 连接一断，后台按“客户端断开”同样中止模型（chatCompletionHandler 的 triggerClientDisconnectAbort），不用等这次通知。
        if (closeLocal) stopReader('user-stop');
        let upstreamAccepted = closeLocal;
        try {
            let settings = task?.transport;
            if (!settings) {
                const settingsPath = path.join(APP_DATA_ROOT_IN_PROJECT, 'settings.json');
                if (!await fs.pathExists(settingsPath)) return { success: false, error: 'Settings file not found.' };
                settings = await fs.readJson(settingsPath);
            }
            const { vcpServerUrl: vcpUrl, vcpApiKey } = settings;

            if (!vcpUrl) {
                return { success: false, error: 'VCP Server URL is not configured.' };
            }

            if (findStreamTask(messageId) !== task) return { success: false, code: 'STALE_REQUEST' };
            const interruptUrl = vcpServerEndpoint(vcpUrl, 'interrupt');

            console.log(`[Main - interrupt] Sending interrupt for messageId: ${messageId} to ${interruptUrl}`);

            const response = await fetch(interruptUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${vcpApiKey}`
                },
                body: JSON.stringify({
                    requestId: messageId // Corrected to requestId to match user's edit
                }),
                // 服务卡住时中止请求本身也会挂住，停止按钮跟着卡几分钟；超时就走下面的本地收尾
                signal: AbortSignal.timeout(INTERRUPT_TIMEOUT_MS)
            });

            if (!response.ok) {
                const failure = await readChatHttpError(response);
                console.error('[Main - interrupt]', failure.error);
                return { success: false, ...failure };
            }

            const result = await response.json();
            const responseError = chatResponseError(result);
            if (responseError) return { success: false, error: responseError.message, status: responseError.status };
            console.log(`[Main - interrupt] Interrupt signal sent successfully for ${messageId}. Response:`, result.message);
            upstreamAccepted = true;
            // 上游接受了却不断流：窗口等到点就本地放弃，这里同时断开，迟到的内容不会再写进历史。
            if (task?.hosted && !task.entry.admitted && !closeLocal) {
                setTimeout(() => { if (findStreamTask(messageId) === task) stopReader('interrupt-settle-timeout'); }, INTERRUPT_SETTLE_MS).unref?.();
            }
            return { success: true, message: result.message };

        } catch (error) {
            console.error(`[Main - interrupt] Error sending interrupt request for messageId ${messageId}:`, error);
            return { success: false, ...describeChatRequestError(error, undefined, '中止请求失败') };
        } finally {
            // 上游拒绝中止时，侧栏走本地流收尾；同时关闭本 IPC 调用者自己的
            // HTTP 读取。成功中止仍由上游发送终态，保留已接收内容的正常收尾路径。
            if (!upstreamAccepted && !relay) stopReader('interrupt-local-fallback');
        }
    };
    /** 窗口以外的显式停止（modules/services/streamRuntime）：操作号对不上就拒绝，已收到的部分照常保存。 */
    stopHostedReply = ({ messageId, operationId }) => {
        const op = streamHost?.get(messageId);
        if (op?.operationId !== operationId || op.terminal || op.controller.signal.aborted) return { success: false, code: 'STALE_OPERATION' };
        op.stopAndTell();
        void interruptVcpRequest({ sender: op.sender }, { messageId, streamOperationId: operationId, closeLocal: true });
        return { success: true };
    };
    ipcMain.handle('interrupt-vcp-request', async (event, data) => {
        const matched = Boolean(findStreamTask(data?.messageId)); // 请求已登记，停止不会漏
        if (!matched) contextService?.stopLaunch?.(data?.messageId);
        return { ...await interruptVcpRequest(event, data), matched };
    });
    backgroundTransport = {
        send(signal, url, key, messages, config, id, group, context) {
            if (config.stream !== false || group) throw new Error('后台任务仅支持非流式单聊');
            signal.throwIfAborted();
            return sendToVCP({ sender: mainWindow.webContents, backgroundSignal: signal }, url, key, messages, config, id, false, context);
        },
        interrupt: id => interruptVcpRequest({sender: mainWindow.webContents}, {messageId: id}),
    };

    ipcMain.handle('get-unread-topic-counts', async () => {
        const counts = {};
        try {
            const agentDirs = await fs.readdir(AGENT_DIR, { withFileTypes: true });
            await Promise.all(agentDirs.map(async (dirent) => {
                if (!dirent.isDirectory()) return;
                const agentId = dirent.name;
                const configPath = path.join(AGENT_DIR, agentId, 'config.json');
                if (!await fs.pathExists(configPath)) return;

                let config;
                try {
                    config = agentConfigManager
                        ? await agentConfigManager.readAgentConfig(agentId)
                        : await fs.readJson(configPath);
                } catch (configError) {
                    console.error(`读取 Agent 配置失败: ${configPath}`, configError);
                    return;
                }
                if (!Array.isArray(config?.topics) || config.topics.length === 0) return;

                let totalCount = 0;
                let hasUnreadMarker = false;
                for (const topic of config.topics) {
                    // 唯信磁盘持久化 topic.unread === true 为前置门控，已读话题零 history.json IO
                    if (topic?.unread !== true) continue;

                    if (topic.unreadSource === 'manual') {
                        hasUnreadMarker = true;
                        continue;
                    }

                    let history = [];
                    try {
                        history = await historyMutationQueue.read({
                            itemId: agentId,
                            itemType: 'agent',
                            topicId: topic.id,
                        });
                    } catch (readJsonError) {
                        console.error(`读取话题历史失败 (${agentId}/${topic.id}):`, readJsonError);
                        hasUnreadMarker = true;
                        continue;
                    }

                    const topicCount = calculateTopicUnreadCount(topic, history);
                    if (topicCount > 0) {
                        totalCount += topicCount;
                    } else if (topicCount === -1) {
                        hasUnreadMarker = true;
                    }
                }

                if (totalCount > 0) {
                    counts[agentId] = totalCount;
                } else if (hasUnreadMarker) {
                    // 只有未读标记而无数字计数时返回 0（前端识别为仅显示圆点）
                    counts[agentId] = 0;
                }
            }));
            return { success: true, counts };
        } catch (error) {
            console.error('获取未读话题计数时出错:', error);
            return { success: false, error: error.message, counts: {} };
        }
    });

    // Dragging an Agent badge acknowledges automatic unread markers, never manual bookmarks.
    ipcMain.handle('clear-agent-auto-unread', async (_event, agentId) => {
        if (typeof agentId !== 'string' || !agentId.trim() || /[\\/:\0]/.test(agentId) || /^\.{1,2}$/.test(agentId)) {
            return { success: false, error: '无效的 Agent ID' };
        }
        try {
            return await agentConfigManager.runAgentOperation(agentId, async () => {
                const { configPath } = agentConfigManager.getAgentPaths(agentId);
                if (!await fs.pathExists(configPath)) throw new Error('AGENT_DELETED');
                const config = await agentConfigManager.readAgentConfig(agentId);
                if (!Array.isArray(config.topics)) throw new Error('缺少话题列表');
                const clearedIds = [];
                let hasManual = false;
                const topics = config.topics.map(topic => {
                    if (topic?.unread !== true) return topic;
                    if (topic.unreadSource === 'manual') {
                        hasManual = true;
                        return topic;
                    }
                    clearedIds.push(topic.id);
                    const next = { ...topic, unread: false };
                    delete next.unreadSource;
                    return next;
                });
                if (clearedIds.length) {
                    await agentConfigManager.writeAgentConfig(agentId, { ...config, topics }, { requireExisting: true });
                }
                return { success: true, clearedIds, hasManual };
            });
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    // Part A: 设置话题未读状态
    ipcMain.handle('set-topic-unread', async (event, agentId, topicId, unread, source = 'manual') => {
        try {
            if (!agentId || !topicId || typeof unread !== 'boolean') {
                return { success: false, error: '缺少有效的 agentId、topicId 或 unread 参数。' };
            }

            if (!agentConfigManager) {
                return { success: false, error: 'AgentConfigManager 未初始化，无法安全更新话题未读状态。' };
            }

            const resolvedSource = isAuthoritativeUnreadSource(source) ? source : 'manual';
            let unreadSource = null;
            await agentConfigManager.updateAgentConfig(agentId, existingConfig => {
                if (!Array.isArray(existingConfig.topics)) {
                    throw new Error('配置文件损坏或缺少话题列表');
                }

                let found = false;
                const topics = existingConfig.topics.map(topic => {
                    if (topic.id !== topicId) return topic;

                    found = true;
                    const updatedTopic = { ...topic, unread };
                    if (unread) {
                        updatedTopic.unreadSource = resolvedSource;
                        unreadSource = resolvedSource;
                    } else {
                        delete updatedTopic.unreadSource;
                    }
                    return updatedTopic;
                });

                if (!found) {
                    throw new Error(`未找到话题 ${topicId}`);
                }

                return { ...existingConfig, topics };
            });

            return {
                success: true,
                unread,
                unreadSource
            };
        } catch (error) {
            console.error('[setTopicUnread] Error:', error);
            return { success: false, error: error.message };
        }
    });

    const topicMarkerStore = createTopicMarkerStore({
        settingsPath: path.join(APP_DATA_ROOT_IN_PROJECT, 'topic-marker-settings.json')
    });

    ipcMain.handle('get-topic-marker-settings', async () => {
        try {
            const settings = await topicMarkerStore.readSettings();
            return { success: true, settings };
        } catch (error) {
            console.error('[getTopicMarkerSettings] Error:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('save-topic-marker-settings', async (_event, nextSettings) => {
        try {
            const settings = await topicMarkerStore.updateSettings(nextSettings);
            if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
                mainWindow.webContents.send('topic-marker-settings-updated', settings);
            }
            return { success: true, settings };
        } catch (error) {
            console.error('[saveTopicMarkerSettings] Error:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('save-agent-topic-marker', async (_event, agentId, topicId, rawMarker) => {
        try {
            if (!agentId || !topicId) {
                return { success: false, error: '缺少有效的 agentId 或 topicId 参数。' };
            }
            if (!agentConfigManager) {
                return { success: false, error: 'AgentConfigManager 未初始化，无法安全保存话题标记。' };
            }

            const normalizedMarker = normalizeTopicMarker(rawMarker);
            let savedTopics = null;
            await agentConfigManager.updateAgentConfig(agentId, existingConfig => {
                if (!Array.isArray(existingConfig.topics)) {
                    throw new Error('配置文件损坏或缺少话题列表');
                }
                let found = false;
                const topics = existingConfig.topics.map(topic => {
                    if (topic.id !== topicId) return topic;
                    found = true;
                    const updatedTopic = { ...topic };
                    if (normalizedMarker) {
                        updatedTopic.marker = normalizedMarker;
                    } else {
                        delete updatedTopic.marker;
                    }
                    return updatedTopic;
                });
                if (!found) {
                    throw new Error(`未找到话题 ${topicId}`);
                }
                savedTopics = topics;
                return { ...existingConfig, topics };
            });

            return {
                success: true,
                marker: normalizedMarker,
                topics: savedTopics
            };
        } catch (error) {
            console.error('[saveAgentTopicMarker] Error:', error);
            return { success: false, error: error.message };
        }
    });

    ipcHandlersRegistered = true;
}

module.exports = {
    initialize,
    getVcpStreamTaskSnapshot,
    stopHostedReply: target => stopHostedReply(target),
    saveRepliesForQuit: async () => { await quitSource?.saveRepliesForQuit(); },
    partialReplies: () => quitSource?.partialReplies() ?? [],
    hasActiveSideChatWork: () => streamHost?.hasActiveSideWork() ?? false,
    getBackgroundChatTransport,
    // 退出时停掉 Rust 流式数据面；没启动过就什么也不做。
    stopStreamCore: () => loadedStreamCore?.stopStreamCore(),
    forceStopStreamCore: () => loadedStreamCore?.forceStopStreamCore(),
};
