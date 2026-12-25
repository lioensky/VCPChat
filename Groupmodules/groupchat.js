// Groupmodules/groupchat.js - 群聊核心逻辑模块

const fs = require('fs-extra');
const path = require('path');
const { ipcMain } = require('electron');
const crypto = require('crypto');
const { withTopicGenerationLease, untilJournaled } = require('../modules/services/topicGenerationLease');
// 前一位的回复可能很长，排队的发言和邀请要等到它结束；停止时由队列中止标记收回。
const GROUP_TURN_WAIT_MS = 24 * 60 * 60 * 1000;
const NO_ONE_WAITING = ['NO_WAITING_SPEAKER', 'HANDOFF_CANCELLED'];
const contextSanitizer = require('../modules/contextSanitizer');
const { beginTrajectoryCall, sessionKeyFromContext, sourceFromContext } = require('../modules/modelTrajectory');
const fileManager = require('../modules/fileManager');
const canvasHandlers = require('../modules/ipc/canvasHandlers');
const tavernHandlers = require('../modules/ipc/tavernHandlers');
const tavernEngine = require('../modules/tavernRulesEngine');

// 群聊模式策略模块
const sequentialMode = require('./modes/sequentialMode');
const natureRandomMode = require('./modes/natureRandomMode');
const inviteOnlyMode = require('./modes/inviteOnlyMode');
const {
    DEFAULT_JEV_MODE_SETTINGS,
    normalizeJevModeSettings
} = require('./modes/jevDecisionMode');
const { JevGroupSessionOrchestrator } = require('./jevGroupSessionOrchestrator');
const {
    DEFAULT_GROUP_CONTEXT_MESSAGE_WINDOW_SIZE,
    normalizeGroupContextWindowSettings,
    selectGroupContextHistory
} = require('./groupContextWindow');

// 话题标题管理模块
const topicTitleManager = require('./topicTitleManager');
const { noteToolApprovalMessage, isWaitingForToolApproval, isWatchdogAbort, withWatchdogNote, getGroupErrorMessage, normalizeGroupFetchError } = require('./streamWatchdog');
const { resolveGroupChatUrl } = require('./groupChatUrl');
const { vcpServerEndpoint } = require('../modules/utils/vcpServerRoutes');
const { readChatHttpError, chatResponseError } = require('../modules/chatRequestError');
const { CHAT_STREAM_TIMEOUT_MS, getChatStreamDispatcher } = require('../modules/chat/sleepStreamIdle');
const { createGroupStreamHistory, projectGroupFloor } = require('./groupHostedHistory');

const GROUP_TTFT_TIMEOUT_MS = CHAT_STREAM_TIMEOUT_MS;
const GROUP_CHUNK_IDLE_TIMEOUT_MS = CHAT_STREAM_TIMEOUT_MS;

// 流式 HTTP 错误响应不会进入正文看门狗，单独兜底。
async function readGroupHttpError(response, controller) {
    const timer = setTimeout(() => controller.abort('error_body_timeout'), GROUP_CHUNK_IDLE_TIMEOUT_MS);
    try {
        return await readChatHttpError(response);
    } finally {
        clearTimeout(timer);
    }
}

// 模式注册表 - 添加新模式只需在此注册
const CHAT_MODES = {
    'sequential': sequentialMode,
    'naturerandom': natureRandomMode,
    'invite_only': inviteOnlyMode,
    'game': { determineSpeakers() { return []; } }
};

const activeRequestControllers = new Map();
const groupQueueCancellationVersions = new Map();
const CANVAS_PLACEHOLDER = '{{VCPChatCanvas}}';
const GROUP_SESSION_WATCHER_PLACEHOLDER = '{{VCPChatGroupSessionWatcher}}';
const WORKSPACE_PLACEHOLDER_HINT = '{{VCPChatWorkSpace';

// {{VCPChatWorkSpace}} / {{VCPChatWorkSpace:文件夹名}}：展开为工作区目录树。
// 延迟 require，避免与主进程模块初始化顺序耦合；失败时保留原文，不阻断群聊。
async function expandWorkspacePlaceholdersInPrompt(text, snapshot = null) {
    if (typeof text !== 'string' || !text.includes(WORKSPACE_PLACEHOLDER_HINT)) return text;
    try {
        const { expandPlaceholders } = require('../modules/ipc/workspaceHandlers');
        return typeof expandPlaceholders === 'function' ? await expandPlaceholders(text, snapshot) : text;
    } catch (error) {
        console.warn('[GroupChat] 工作区占位符展开失败，保留原文:', error?.message || error);
        return text;
    }
}


let mainAppPaths = {}; // 将由 main.js 初始化时传入
let groupHistoryMutationQueue = null;
let groupTopicAdmission = null;
let groupJevService = null;
let groupAgentConfigLoader = null;
let groupTopicUpdatedNotifier = null;
let groupStreamHost = null; // 所有入口都关闭时为空
let jevSessionOrchestrator = null;
const groupStreamCallbacks = new Map();
const ordinaryGroupRuns = new Map();
let stoppedReplies = null; // 退出时停下的发言，见 partialReplies
let quitting = false; // 退出中：正在发言的停下保存，后面的不再开始

function getGroupQueueKey(groupId, topicId) {
    return `${String(groupId)}\u0000${String(topicId)}`;
}

function createGroupQueueContext(groupId, topicId) {
    const queueKey = getGroupQueueKey(groupId, topicId);
    const cancellationVersion = groupQueueCancellationVersions.get(queueKey) || 0;

    return Object.freeze({
        groupId,
        topicId,
        cancellationVersion,
        isAborted() {
            return quitting || (groupQueueCancellationVersions.get(queueKey) || 0) !== cancellationVersion;
        }
    });
}

function registerActiveGroupRequest(messageId, controller, groupId, topicId) {
    activeRequestControllers.set(messageId, {
        controller,
        groupId,
        topicId
    });
}

const GROUP_REMOTE_INTERRUPT_TIMEOUT_MS = 5000;

function buildGroupStreamContext({ groupId, topicId, agentId, agentName, agentConfig }) {
    return {
        groupId,
        topicId,
        agentId,
        agentName,
        avatarUrl: agentConfig?.avatarUrl ?? null,
        avatarColor: agentConfig?.avatarCalculatedColor ?? null,
        isGroupMessage: true
    };
}

function buildGroupAssistantHistoryEntry({
    id,
    groupId,
    topicId,
    agentId,
    agentName,
    agentConfig,
    assistantSegments,
    content = '',
    modelResolution = null,
    model = undefined,
    interrupted = false,
    finishReason = undefined,
    timestamp = Date.now()
}) {
    const resolvedModel = model !== undefined ? model : modelResolution?.effectiveModel;
    return {
        role: 'assistant',
        name: agentName,
        agentId,
        ...(resolvedModel ? {
            model: resolvedModel,
            modelSource: modelResolution?.usingUnifiedModel ? 'group_unified' : 'agent'
        } : {}),
        ...(assistantSegments ? { assistantSegments } : {}),
        content,
        timestamp,
        id,
        isGroupMessage: true,
        groupId,
        topicId,
        avatarUrl: agentConfig?.avatarUrl ?? null,
        avatarColor: agentConfig?.avatarCalculatedColor ?? null,
        ...(interrupted ? { interrupted: true } : {}),
        ...(finishReason ? { finishReason } : {})
    };
}

async function sendRemoteGroupInterrupt(messageId) {
    try {
        const globalSettings = await getVcpGlobalSettings();
        if (!globalSettings.vcpUrl || !globalSettings.vcpApiKey) return false;

        const interruptUrl = vcpServerEndpoint(globalSettings.vcpUrl, 'interrupt');

        console.log(`[GroupChat] Sending remote interrupt request to: ${interruptUrl}`);
        const response = await fetch(interruptUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${globalSettings.vcpApiKey}`
            },
            body: JSON.stringify({ requestId: messageId, messageId }),
            ...(typeof AbortSignal?.timeout === 'function'
                ? { signal: AbortSignal.timeout(GROUP_REMOTE_INTERRUPT_TIMEOUT_MS) }
                : {})
        });

        if (response.ok) {
            const result = await response.json();
            console.log('[GroupChat] Remote interrupt success:', result.message);
            return true;
        }

        const errorText = await response.text();
        console.error('[GroupChat] Remote interrupt failed:', response.status, errorText);
    } catch (remoteError) {
        console.error('[GroupChat] Error sending remote interrupt:', remoteError);
    }
    return false;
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

function attachTimestampMetaToVcpMessage(vcpMessage, historyMessage) {
    if (!vcpMessage || !historyMessage || !historyMessage.id || typeof historyMessage.timestamp !== 'number') {
        return vcpMessage;
    }
    return {
        ...vcpMessage,
        __vcpchatTimestampMeta: {
            messageId: historyMessage.id,
            role: historyMessage.role,
            timestamp: historyMessage.timestamp
        }
    };
}

function buildTrustedGroupRequestContext(context = null, requestId = null) {
    if (!context || typeof context !== 'object') return null;
    const groupId = typeof context.groupId === 'string' ? context.groupId.trim() : '';
    const topicId = typeof context.topicId === 'string' ? context.topicId.trim() : '';
    if (!groupId || !topicId) return null;
    return {
        ...(typeof requestId === 'string' && requestId.trim() ? { requestId: requestId.trim() } : {}),
        ...(typeof context.agentId === 'string' && context.agentId.trim() ? { agentId: context.agentId.trim() } : {}),
        ...(typeof context.agentName === 'string' && context.agentName.trim() ? { agentName: context.agentName.trim() } : {}),
        groupId,
        topicId,
        ownerType: 'group',
        ownerId: groupId,
        isGroupMessage: true
    };
}

function buildVcpChatExtensionsFromMessages(messages, context = null, requestId = null) {
    const messageTimestampBindings = [];
    messages.forEach((message, index) => {
        const meta = message && message.__vcpchatTimestampMeta;
        if (!meta || !meta.messageId || typeof meta.timestamp !== 'number') {
            return;
        }
        messageTimestampBindings.push({
            messageId: meta.messageId,
            role: message.role || meta.role,
            timestamp: meta.timestamp,
            timestampIso: new Date(meta.timestamp).toISOString(),
            source: 'client_history',
            sentMessageHash: hashSentMessage(message),
            sentMessageIndex: index
        });
    });

    const requestContext = buildTrustedGroupRequestContext(context, requestId);
    if (messageTimestampBindings.length === 0 && !requestContext) {
        return null;
    }

    return {
        schemaVersion: 1,
        ...(requestContext ? { requestContext } : {}),
        ...(messageTimestampBindings.length > 0 ? {
            messageMetadataMode: 'hash_only',
            messageTimestampBindings
        } : {})
    };
}

function stripInternalMessageMetadata(messages) {
    return messages.map(message => {
        if (!message || typeof message !== 'object') return message;
        const { __vcpchatTimestampMeta, ...cleanMessage } = message;
        return cleanMessage;
    });
}

function buildGroupRequestBody(messagesForAI, modelConfig, messageId, context = null, rules = []) {
    const { HOSTED_NATIVE_FC_RULE, applyHostedNativeFc } = require('../modules/chat/hostedNativeFc');
    const vcpchatExtensions = buildVcpChatExtensionsFromMessages(messagesForAI, context, messageId);
    const requestBody = {
        messages: stripInternalMessageMetadata(messagesForAI),
        ...modelConfig,
        messageId,
        requestId: messageId
    };
    if (vcpchatExtensions) {
        requestBody.vcpchatExtensions = vcpchatExtensions;
    }
    const fc = rules.find(rule => rule.runtimeSwitch === true && rule.id === HOSTED_NATIVE_FC_RULE.id && rule.enabled === true);
    if (fc) applyHostedNativeFc(requestBody, fc.functionDescription);
    return requestBody;
}

/**
 * 初始化模块所需的路径配置
 * @param {object} paths - 包含 APP_DATA_ROOT_IN_PROJECT, AGENTS_DIR, USER_DATA_DIR, SETTINGS_FILE 等路径的对象
 */
function initializePaths(paths) {
    mainAppPaths = {
        ...paths,
        AGENT_GROUPS_DIR: path.join(paths.APP_DATA_ROOT_IN_PROJECT, 'AgentGroups'),
    };
    fs.ensureDirSync(mainAppPaths.AGENT_GROUPS_DIR);
    console.log('[GroupChat] Paths initialized. AgentGroups directory ensured:', mainAppPaths.AGENT_GROUPS_DIR);
}

function initializeRuntimeServices({
    historyMutationQueue = null,
    topicAdmission = null,
    jevService = null,
    getAgentConfigById = null,
    notifyTopicUpdated = null,
    streamHost = null
} = {}) {
    groupHistoryMutationQueue = historyMutationQueue;
    groupTopicAdmission = topicAdmission;
    groupJevService = jevService;
    groupAgentConfigLoader = getAgentConfigById;
    groupTopicUpdatedNotifier = typeof notifyTopicUpdated === 'function' ? notifyTopicUpdated : null;
    groupStreamHost = streamHost;
    unwatchDeletion?.();
    unwatchDeletion = historyMutationQueue?.watchDeletion?.(stopDeletedTopic);
    jevSessionOrchestrator = null;
}

/** 话题（不给 topicId 就是整个群）已删除：停掉正在生成的发言和后面的队列，不等它自己结束。 */
let unwatchDeletion = null;
function stopDeletedTopic({ itemId, itemType, topicId }) {
    if (itemType !== 'group') return;
    const here = run => run.groupId === itemId && (!topicId || run.topicId === topicId);
    for (const key of ordinaryGroupRuns.keys()) {
        const [groupId, runTopicId] = key.split('\u0000');
        if (here({ groupId, topicId: runTopicId })) groupQueueCancellationVersions.set(key, (groupQueueCancellationVersions.get(key) || 0) + 1);
    }
    for (const session of jevSessionOrchestrator?.sessions.values() ?? []) {
        if (session.runPromise && here(session)) void jevSessionOrchestrator.interrupt(session.groupId, session.topicId, { abortCurrent: true });
    }
    for (const [messageId, request] of activeRequestControllers) {
        if (!here(request)) continue;
        request.controller.abort();
        void sendRemoteGroupInterrupt(messageId);
    }
}

function openGroupStream(entry, send) {
    return groupStreamHost?.open(entry, send) ?? { send, push() {}, saving() {}, saved() {}, close() {} };
}

function emitGroupTopicUpdated(payload) {
    if (!payload || typeof groupTopicUpdatedNotifier !== 'function') return;
    try {
        groupTopicUpdatedNotifier(payload);
    } catch (error) {
        console.warn('[GroupChat] Failed to notify group topic update:', error);
    }
}

async function maybeSummarizeGroupTopic(groupId, topicId) {
    if (!groupId || !topicId) return;
    const finalGroupConfigForSummary = await getAgentGroupConfig(groupId);
    if (!finalGroupConfigForSummary || finalGroupConfigForSummary.error || finalGroupConfigForSummary.mode === 'game') {
        return;
    }
    const finalGroupHistoryForSummary = await readLatestGroupHistory(groupId, topicId);
    if (!Array.isArray(finalGroupHistoryForSummary) || finalGroupHistoryForSummary.length === 0) {
        return;
    }
    const latestGlobalVcpSettingsForSummary = await getVcpGlobalSettings();
    await topicTitleManager.triggerSummarizationIfNeeded(
        groupId,
        topicId,
        finalGroupHistoryForSummary,
        latestGlobalVcpSettingsForSummary,
        finalGroupConfigForSummary,
        emitGroupTopicUpdated,
        saveGroupTopicTitle
    );
}

function getGroupHistoryDescriptor(groupId, topicId) {
    return { itemId: groupId, itemType: 'group', topicId };
}

async function readLatestGroupHistory(groupId, topicId) {
    if (groupHistoryMutationQueue) {
        return groupHistoryMutationQueue.read(getGroupHistoryDescriptor(groupId, topicId));
    }
    return getGroupChatHistory(groupId, topicId);
}

async function appendGroupHistoryMessage(groupId, topicId, message) {
    if (groupHistoryMutationQueue) {
        const result = await groupHistoryMutationQueue.mutate(
            getGroupHistoryDescriptor(groupId, topicId),
            history => {
                if (!history.some(entry => entry?.id === message?.id)) history.push(message);
                return history;
            },
            { requireExisting: true }
        );
        return result.history;
    }
    const historyPath = path.join(mainAppPaths.USER_DATA_DIR, groupId, 'topics', topicId, 'history.json');
    const history = await getGroupChatHistory(groupId, topicId);
    if (!history.some(entry => entry?.id === message?.id)) history.push(message);
    await fs.writeJson(historyPath, history, { spaces: 2 });
    return history;
}

const SAVE_RETRY_MS = [100, 300, 600]; // 历史文件被别的程序开着，多半一会儿就放开
/**
 * 交出并写入一条回复。写不上时抛出的错误带 replyUnsaved：正文已经收完，只是没存上，
 * 调用方不能当成生成失败，再拿报错说明去占它的位置。
 */
async function saveGroupReply(stream, groupId, topicId, message, terminal) {
    stream.saving(message);
    for (let attempt = 0; ; attempt++) {
        try {
            return await appendGroupHistoryMessage(groupId, topicId, terminal);
        } catch (error) {
            if (['EPERM', 'EACCES', 'EBUSY'].includes(error?.code) && attempt < SAVE_RETRY_MS.length) {
                await new Promise(resolve => setTimeout(resolve, SAVE_RETRY_MS[attempt]));
                continue;
            }
            console.error(`[GroupChat] 回复没能写进历史 (msgId: ${message.id}):`, error);
            throw Object.assign(new Error(`回复未能保存：${getGroupErrorMessage(error)}`, { cause: error }), { replyUnsaved: true });
        }
    }
}

function setGroupStreamCallback(groupId, topicId, callback) {
    if (typeof callback === 'function') {
        groupStreamCallbacks.set(getGroupQueueKey(groupId, topicId), callback);
    }
}

function emitGroupStreamEvent(groupId, topicId, payload) {
    const callback = groupStreamCallbacks.get(getGroupQueueKey(groupId, topicId));
    if (typeof callback === 'function') callback(payload);
}

function detectMentionedAgentIds(text, members) {
    const normalized = typeof text === 'string' ? text.toLowerCase() : '';
    return members
        .filter(member => {
            const name = String(member?.name || '').trim().toLowerCase();
            return name && normalized.includes(`@${name}`);
        })
        .map(member => member.id);
}

function ensureJevSessionOrchestrator() {
    if (jevSessionOrchestrator) return jevSessionOrchestrator;
    if (!groupJevService || typeof groupAgentConfigLoader !== 'function') {
        throw new Error('JEV 群聊运行时尚未初始化。');
    }
    jevSessionOrchestrator = new JevGroupSessionOrchestrator({
        jevService: groupJevService,
        loadGroupConfig: getAgentGroupConfig,
        loadActiveMembers: async groupConfig => {
            const configs = await Promise.all(
                (groupConfig?.members || []).map(id => groupAgentConfigLoader(id))
            );
            return configs.filter(config => config && !config.error);
        },
        readHistory: readLatestGroupHistory,
        transferWaitingAdmission: async ({ groupId, topicId, token, handoffOwner }) => {
            if (!groupTopicAdmission) throw new Error('JEV admission runtime missing');
            return untilJournaled(groupTopicAdmission, () => groupTopicAdmission.transferToWaiting(
                getGroupHistoryDescriptor(groupId, topicId), token, handoffOwner));
        },
        // 这里的批次还没有派发给任何成员，消息已在历史里；裁判失败也不该清掉后面排队的消息。
        finalizeAdmission: async ({ groupId, topicId, token }) => {
            if (!groupTopicAdmission) throw new Error('JEV admission runtime missing');
            const result = await untilJournaled(groupTopicAdmission, () => groupTopicAdmission.release(
                getGroupHistoryDescriptor(groupId, topicId), token, { saved: true }));
            if (!result?.success) throw new Error(result?.code || 'JEV admission finalization failed');
        },
        runAgent: async ({ groupId, topicId, agent, signal, admissionToken, handoffOwner }) => {
            const callback = groupStreamCallbacks.get(getGroupQueueKey(groupId, topicId));
            return await handleInviteAgentToSpeak(
                groupId,
                topicId,
                agent.id,
                callback,
                groupAgentConfigLoader,
                { skipSummary: true, signal, admissionToken, handoffOwner }
            );
        },
        emitEvent: event => emitGroupStreamEvent(
            event.context.groupId,
            event.context.topicId,
            event
        ),
        onAgentTurnCompleted: ({ groupId, topicId }) => maybeSummarizeGroupTopic(groupId, topicId),
        onSessionSettled: ({ groupId, topicId }) => maybeSummarizeGroupTopic(groupId, topicId),
        logger: console
    });
    return jevSessionOrchestrator;
}

/**
 * 获取群聊会话监控信息
 * @param {string} groupId - 群组ID
 * @param {string} topicId - 话题ID
 * @returns {Promise<object>} - 群聊会话监控信息
 */
async function getGroupSessionWatcher(groupId, topicId) {
    try {
        if (!mainAppPaths.USER_DATA_DIR) {
            return {
                status: "error",
                error: "用户数据目录未初始化",
                timestamp: new Date().toISOString(),
                displayTime: new Date().toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai' })
            };
        }

        const groupHistoryPath = path.join(mainAppPaths.USER_DATA_DIR, groupId, 'topics', topicId, 'history.json');

        if (await fs.pathExists(groupHistoryPath)) {
            const stats = await fs.stat(groupHistoryPath);
            const historyContent = await fs.readJson(groupHistoryPath);

            return {
                status: "active",
                currentSession: {
                    groupId: groupId,
                    topicId: topicId,
                    filePath: groupHistoryPath,
                    lastModified: stats.mtime.toISOString(),
                    lastModifiedDisplay: stats.mtime.toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai' }),
                    modifiedTimestamp: stats.mtime.getTime(),
                    size: stats.size,
                    messageCount: historyContent.length
                },
                timestamp: new Date().toISOString(),
                displayTime: new Date().toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai' })
            };
        } else {
            return {
                status: "no_session",
                message: `未找到群聊会话文件: ${groupHistoryPath}`,
                groupId: groupId,
                topicId: topicId,
                timestamp: new Date().toISOString(),
                displayTime: new Date().toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai' })
            };
        }
    } catch (error) {
        console.error(`[GroupChat] Error in getGroupSessionWatcher for group ${groupId}, topic ${topicId}:`, error.message);
        return {
            status: "error",
            error: error.message,
            groupId: groupId,
            topicId: topicId,
            timestamp: new Date().toISOString(),
            displayTime: new Date().toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai' })
        };
    }
}


/**
 * 获取全局VCP设置（如URL, API Key, 用户名）
 * @returns {Promise<object>}
 */
async function getVcpGlobalSettings() {
    if (mainAppPaths.SETTINGS_FILE && await fs.pathExists(mainAppPaths.SETTINGS_FILE)) {
        try {
            const settings = await fs.readJson(mainAppPaths.SETTINGS_FILE);
            return {
                vcpUrl: settings.vcpServerUrl,
                vcpApiKey: settings.vcpApiKey,
                userName: settings.userName || '用户',
                topicSummaryModel: settings.topicSummaryModel,
                // 添加净化器相关配置
                enableContextSanitizer: settings.enableContextSanitizer === true,
                contextSanitizerDepth: settings.contextSanitizerDepth,
                // 添加元思考链注入配置
                enableThoughtChainInjection: settings.enableThoughtChainInjection === true,
                // 和单聊一致：打开时发言请求走 chatvcp，拿到完整工具结果
                enableVcpToolInjection: settings.enableVcpToolInjection === true
            };
        } catch (e) {
            console.error("[GroupChat] Error reading VCP settings from settings.json", e);
        }
    }
    return {
        vcpUrl: null,
        vcpApiKey: null,
        userName: '用户',
        topicSummaryModel: null,
        // 添加净化器默认值
        enableContextSanitizer: false,
        contextSanitizerDepth: 2,
        // 添加元思考链注入默认值
        enableThoughtChainInjection: false
    };
}

/**
 * Resolve the model that should be used for this agent in group chat.
 * When unified model is enabled, it has priority over per-agent model.
 * @param {object} groupConfig
 * @param {object} agentConfig
 * @returns {{usingUnifiedModel: boolean, unifiedModel: string, agentModel: string, effectiveModel: string}}
 */
function resolveEffectiveModel(groupConfig, agentConfig) {
    const usingUnifiedModel = groupConfig && groupConfig.useUnifiedModel === true;
    const unifiedModel = (groupConfig && typeof groupConfig.unifiedModel === 'string')
        ? groupConfig.unifiedModel.trim()
        : '';
    const agentModel = (agentConfig && typeof agentConfig.model === 'string')
        ? agentConfig.model.trim()
        : '';

    return {
        usingUnifiedModel,
        unifiedModel,
        agentModel,
        effectiveModel: usingUnifiedModel ? unifiedModel : agentModel
    };
}



function normalizeUniqueStringArray(value) {
    if (!Array.isArray(value)) return [];
    return value.filter((item, index) => (
        typeof item === 'string'
        && item.trim() !== ''
        && value.indexOf(item) === index
    ));
}

function normalizeGroupModeSettings(config = {}) {
    const members = normalizeUniqueStringArray(config.members);
    const existingModeSettings = config.modeSettings && typeof config.modeSettings === 'object'
        ? config.modeSettings
        : {};
    const legacySequentialOrder = normalizeUniqueStringArray(config.sequentialSpeakerOrder);
    const configuredSequentialOrder = normalizeUniqueStringArray(
        existingModeSettings.sequential?.speakerOrder
    );
    const preferredSequentialOrder = configuredSequentialOrder.length > 0
        ? configuredSequentialOrder
        : legacySequentialOrder;
    const memberSet = new Set(members);
    const sequentialSpeakerOrder = [
        ...preferredSequentialOrder.filter(memberId => memberSet.has(memberId)),
        ...members.filter(memberId => !preferredSequentialOrder.includes(memberId))
    ];

    const legacyMemberTags = config.memberTags && typeof config.memberTags === 'object'
        ? config.memberTags
        : {};
    const naturalSettings = existingModeSettings.naturerandom && typeof existingModeSettings.naturerandom === 'object'
        ? existingModeSettings.naturerandom
        : {};
    const memberTags = {
        ...legacyMemberTags,
        ...(naturalSettings.memberTags && typeof naturalSettings.memberTags === 'object'
            ? naturalSettings.memberTags
            : {})
    };
    const tagMatchMode = naturalSettings.tagMatchMode === 'natural' || config.tagMatchMode === 'natural'
        ? 'natural'
        : 'strict';

    const jevSettings = normalizeJevModeSettings(existingModeSettings.jev, members);

    return {
        ...config,
        ...normalizeGroupContextWindowSettings(config),
        members,
        modeSettings: {
            ...existingModeSettings,
            sequential: {
                ...(existingModeSettings.sequential || {}),
                speakerOrder: sequentialSpeakerOrder
            },
            naturerandom: {
                ...naturalSettings,
                tagMatchMode,
                memberTags
            },
            invite_only: {
                ...(existingModeSettings.invite_only || {})
            },
            jev: jevSettings
        },
        // 同步旧字段，确保旧版本客户端仍能读取。
        sequentialSpeakerOrder,
        tagMatchMode,
        memberTags
    };
}


/**
 * 创建一个新的 AgentGroup
 * @param {string} groupName - 群组名称
 * @param {object} initialConfig - 可选的初始配置
 * @returns {Promise<object>} - 包含成功状态和群组信息的对象
 */
async function createAgentGroup(groupName, initialConfig = {}) {
    if (!mainAppPaths.AGENT_GROUPS_DIR) {
        return { success: false, error: 'GroupChat module paths not initialized.' };
    }
    try {
        const now = Date.now();
        const rawSanitized = String(groupName || '').replace(/[^a-zA-Z0-9_-]/g, '_');
        const hasAlnum = /[a-zA-Z0-9]/.test(rawSanitized);
        const groupId = hasAlnum
            ? `_Group_${rawSanitized.replace(/^_+|_+$/g, '')}_${now}`
            : `_Group_${now}`; // 统一可读前缀，避免纯中文名坍缩为连续下划线
        const groupDir = path.join(mainAppPaths.AGENT_GROUPS_DIR, groupId);

        if (await fs.pathExists(groupDir)) {
            return { success: false, error: 'AgentGroup 文件夹已存在（ID冲突）。' };
        }
        await fs.ensureDir(groupDir);

        const defaultConfig = {
            id: groupId,
            name: groupName,
            avatar: null,
            avatarCalculatedColor: null, // 新增：用于存储头像计算出的颜色
            members: [],
            mode: 'sequential', // 可选: 'sequential', 'naturerandom', 'invite_only', 'jev'
            modeSettings: {
                sequential: { speakerOrder: [] },
                naturerandom: { tagMatchMode: 'strict', memberTags: {} },
                invite_only: {},
                jev: { ...DEFAULT_JEV_MODE_SETTINGS, memberStyles: {} }
            },
            // 兼容旧版本读取；权威配置保存在 modeSettings。
            sequentialSpeakerOrder: [],
            tagMatchMode: 'strict',
            memberTags: {},
            groupPrompt: '',
            invitePrompt: '[系统邀请指令:] 现在轮到你{{VCPChatAgentName}}发言了。系统已经为大家添加[xxx的发言：]这样的标记头，以用于区分不同发言来自谁。大家不用自己再输出自己的发言标记头，也不需要讨论发言标记系统，正常聊天即可。',
            // 模型上下文窗口默认关闭；开启后仅发送最近指定楼层。
            enableContextMessageWindow: false,
            contextMessageWindowSize: DEFAULT_GROUP_CONTEXT_MESSAGE_WINDOW_SIZE,
           // 新增：统一模型设置
           useUnifiedModel: false,
           unifiedModel: '',
            createdAt: Date.now(),
            topics: [{ id: `group_topic_${Date.now()}`, name: "主要群聊", createdAt: Date.now() }]
        };

        const configToSave = normalizeGroupModeSettings({
            ...defaultConfig,
            ...initialConfig,
            modeSettings: {
                ...defaultConfig.modeSettings,
                ...(initialConfig.modeSettings || {})
            },
            id: groupId,
            name: groupName
        });
        await fs.writeJson(path.join(groupDir, 'config.json'), configToSave, { spaces: 2 });

        const defaultTopicHistoryDir = path.join(mainAppPaths.USER_DATA_DIR, groupId, 'topics', configToSave.topics[0].id);
        await fs.ensureDir(defaultTopicHistoryDir);
        await fs.writeJson(path.join(defaultTopicHistoryDir, 'history.json'), [], { spaces: 2 });

        console.log(`[GroupChat] AgentGroup created: ${groupName} (ID: ${groupId})`);
        return { success: true, agentGroup: configToSave };
    } catch (error) {
        console.error('[GroupChat] 创建 AgentGroup 失败:', error);
        return { success: false, error: error.message };
    }
}

/**
 * 获取所有 AgentGroup 列表
 * @returns {Promise<Array<object>>} - AgentGroup 配置对象数组
 */
async function getAgentGroups() {
    if (!mainAppPaths.AGENT_GROUPS_DIR) {
        console.error('[GroupChat] Cannot get agent groups, paths not initialized.');
        return [];
    }
    try {
        const groupFolders = await fs.readdir(mainAppPaths.AGENT_GROUPS_DIR);
        const agentGroups = [];
        for (const folderName of groupFolders) {
            const groupPath = path.join(mainAppPaths.AGENT_GROUPS_DIR, folderName);
            const stat = await fs.stat(groupPath);
            if (stat.isDirectory()) {
                const configPath = path.join(groupPath, 'config.json');
                if (await fs.pathExists(configPath)) {
                    const config = normalizeGroupModeSettings(await fs.readJson(configPath));
                    if (config.avatar) {
                        config.avatarUrl = await versionedGroupAvatarUrl(groupPath, config.avatar);
                    } else {
                        config.avatarUrl = null;
                    }
                    if (mainAppPaths.USER_DATA_DIR && config.id) {
                        config.agentDataPath = path.join(mainAppPaths.USER_DATA_DIR, config.id);
                    }
                    // avatarCalculatedColor 应该已随config加载
                    agentGroups.push(config);
                }
            }
        }
        // TODO: 根据 settings.json 中的 itemOrder 排序 (如果需要，但这通常在renderer端处理)
        agentGroups.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
        return agentGroups;
    } catch (error) {
        console.error('[GroupChat] 获取 AgentGroup 列表失败:', error);
        return [];
    }
}

// Version the avatar URL by modification time so the agent list keeps its
// cached image until the avatar file actually changes.
async function versionedGroupAvatarUrl(groupDir, avatarFile) {
    const avatarPath = path.join(groupDir, avatarFile);
    const stat = await fs.stat(avatarPath).catch(() => null);
    return `file://${avatarPath}?v=${stat ? Math.round(stat.mtimeMs) : Date.now()}`;
}

/**
 * 获取指定 AgentGroup 的配置
 * @param {string} groupId - 群组 ID
 * @returns {Promise<object|null>} - 群组配置对象，或 null (如果未找到)
 */
async function getAgentGroupConfig(groupId) {
    if (!mainAppPaths.AGENT_GROUPS_DIR) return null;
    try {
        const groupDir = path.join(mainAppPaths.AGENT_GROUPS_DIR, groupId);
        const configPath = path.join(groupDir, 'config.json');
        if (await fs.pathExists(configPath)) {
            const config = normalizeGroupModeSettings(await fs.readJson(configPath));
            if (config.avatar) {
                config.avatarUrl = await versionedGroupAvatarUrl(groupDir, config.avatar);
            } else {
                config.avatarUrl = null;
            }
            if (mainAppPaths.USER_DATA_DIR) {
                config.agentDataPath = path.join(mainAppPaths.USER_DATA_DIR, groupId);
            }
            return config;
        }
        return null;
    } catch (error) {
        console.error(`[GroupChat] 获取 AgentGroup ${groupId} 配置失败:`, error);
        return null;
    }
}

/**
 * 保存 AgentGroup 的配置
 * @param {string} groupId - 群组 ID
 * @param {object} configData - 要保存的配置数据
 * @returns {Promise<object>} - 包含成功状态的对象
 */
const groupConfigQueues = new Map();
function runGroupConfigOperation(groupId, operation) {
    const previous = groupConfigQueues.get(groupId) || Promise.resolve();
    const task = previous.catch(() => {}).then(operation);
    groupConfigQueues.set(groupId, task);
    const cleanup = () => { if (groupConfigQueues.get(groupId) === task) groupConfigQueues.delete(groupId); };
    task.then(cleanup, cleanup);
    return task;
}
function mutateGroupConfig(groupId, mutate) {
    return runGroupConfigOperation(groupId, async () => {
        const current = await getAgentGroupConfig(groupId);
        if (!current || current.error) return { success: false, error: current?.error || '群配置不存在' };
        return saveAgentGroupConfigUnlocked(groupId, await mutate(current));
    });
}
function saveAgentGroupConfig(groupId, configData) {
    return mutateGroupConfig(groupId, current => ({
        ...configData,
        conversationOverrides: current.conversationOverrides,
    }));
}
async function saveAgentGroupConfigUnlocked(groupId, configData) {
    if (!mainAppPaths.AGENT_GROUPS_DIR) {
        return { success: false, error: 'GroupChat module paths not initialized.' };
    }
    try {
        const groupDir = path.join(mainAppPaths.AGENT_GROUPS_DIR, groupId);
        const configPath = path.join(groupDir, 'config.json');
        if (!await fs.pathExists(configPath)) return { success: false, error: '群配置不存在或已删除' };

        let existingConfig = {};
        if (await fs.pathExists(configPath)) {
            existingConfig = await fs.readJson(configPath);
        }

        // avatarUrl 是动态生成的，不保存到文件
        // avatar 字段（文件名）应该在 configData 中，如果被修改的话
        // avatarCalculatedColor 也是动态获取的，但如果 main.js 决定持久化它，它应该在 configData 中
        const { avatarUrl, agentDataPath: _ignoredGroupDataPath, ...dataToSave } = configData;

        const mergedModeSettings = {
            ...(existingConfig.modeSettings || {}),
            ...(dataToSave.modeSettings || {})
        };
        Object.keys(mergedModeSettings).forEach(modeName => {
            mergedModeSettings[modeName] = {
                ...(existingConfig.modeSettings?.[modeName] || {}),
                ...(dataToSave.modeSettings?.[modeName] || {})
            };
        });
        const newConfigData = normalizeGroupModeSettings({
            ...existingConfig,
            ...dataToSave,
            modeSettings: mergedModeSettings,
            id: groupId
        });

        // Backend guard: unified model mode must have a non-empty model id.
        if (newConfigData.useUnifiedModel === true) {
            const normalizedUnifiedModel = typeof newConfigData.unifiedModel === 'string'
                ? newConfigData.unifiedModel.trim()
                : '';
            if (!normalizedUnifiedModel) {
                return { success: false, error: '启用群组统一模型时，群组统一模型不能为空。' };
            }
            newConfigData.unifiedModel = normalizedUnifiedModel;
        } else if (typeof newConfigData.unifiedModel === 'string') {
            newConfigData.unifiedModel = newConfigData.unifiedModel.trim();
        }

        if (!['sequential', 'naturerandom', 'invite_only', 'jev', 'game'].includes(newConfigData.mode)) {
            return { success: false, error: `不支持的群聊模式: ${newConfigData.mode}` };
        }

        await fs.writeJson(configPath, newConfigData, { spaces: 2 });
        console.log(`[GroupChat] AgentGroup ${groupId} 配置已保存。`);

        if (newConfigData.avatar) {
            newConfigData.avatarUrl = `file://${path.join(groupDir, newConfigData.avatar)}?t=${Date.now()}`;
        } else {
            newConfigData.avatarUrl = null;
        }
        if (mainAppPaths.USER_DATA_DIR) {
            newConfigData.agentDataPath = path.join(mainAppPaths.USER_DATA_DIR, groupId);
        }
        return { success: true, agentGroup: newConfigData };
    } catch (error) {
        console.error(`[GroupChat] 保存 AgentGroup ${groupId} 配置失败:`, error);
        return { success: false, error: error.message };
    }
}

/**
 * 删除 AgentGroup
 * @param {string} groupId - 群组 ID
 * @returns {Promise<object>} - 包含成功状态的对象
 */
function deleteAgentGroup(groupId) {
    return runGroupConfigOperation(groupId, () => groupHistoryMutationQueue?.runOwner
        ? groupHistoryMutationQueue.runOwner(groupId, () => deleteAgentGroupUnlocked(groupId))
        : deleteAgentGroupUnlocked(groupId));
}
async function deleteAgentGroupUnlocked(groupId) {
    if (!mainAppPaths.AGENT_GROUPS_DIR || !mainAppPaths.USER_DATA_DIR) {
        return { success: false, error: 'GroupChat module paths not initialized.' };
    }
    try {
        const groupDir = path.join(mainAppPaths.AGENT_GROUPS_DIR, groupId);
        const userDataGroupDir = path.join(mainAppPaths.USER_DATA_DIR, groupId);

        if (await fs.pathExists(groupDir)) {
            await fs.remove(groupDir);
        }
        if (await fs.pathExists(userDataGroupDir)) {
            await fs.remove(userDataGroupDir);
        }
        groupHistoryMutationQueue?.topicDeleted?.({ itemId: groupId, itemType: 'group' });
        console.log(`[GroupChat] AgentGroup ${groupId} 已删除。`);
        return { success: true };
    } catch (error) {
        console.error(`[GroupChat] 删除 AgentGroup ${groupId} 失败:`, error);
        return { success: false, error: error.message };
    }
}


/**
 * 插话进来时上一轮还有成员没发言：把这一批交给正在等待的那位；没有人在等就寄存，由下一位取用。
 * @returns {Promise<boolean>} false 表示上一轮已停止或没有下一位了，这一批仍归调用者，应另起一轮
 */
async function joinOrdinaryRun(run, scope, token) {
    if (run.accepting && !run.queueContext.isAborted()) {
        let unblock;
        run.barrier = new Promise(resolve => { unblock = resolve; });
        run.token = token;
        try {
            let result;
            do {
                result = await untilJournaled(groupTopicAdmission,
                    () => groupTopicAdmission.transferToWaiting(scope, token, run.handoffOwner));
                // 等待者每次被唤醒都会短暂离开等待名单，落在这个空档不等于没有人在等；寄存会让双方互等。
            } while (NO_ONE_WAITING.includes(result?.code) && run.speaking && await new Promise(resolve => setImmediate(resolve, true)));
            if (!NO_ONE_WAITING.includes(result?.code)) {
                run.token = null; // 已交出，或占用已不归这一批
                return true;
            }
        } catch (error) {
            run.token = null;
            throw error;
        } finally {
            run.barrier = null;
            unblock();
        }
    } else {
        run.stop.abort(); // 它可能在等我们手里的占用
        await run.finished;
        return false;
    }
    await run.finished;
    return run.token !== token;
}

/**
 * 处理群聊消息，并触发AI响应
 * @param {string} groupId - 群组ID
 * @param {string} topicId - 话题ID
 * @param {object} userMessage - 用户发送的消息对象 { role: 'user', content: { text: '...', image?: 'base64...' }, id: 'messageId', name?: 'UserName' }
 * @param {function} sendStreamChunkToRenderer - 用于发送流式数据的回调函数 (channel, data) => {}
 * @param {function} getAgentConfigById - 函数，用于根据Agent ID获取其完整配置 (agentId) => Promise<AgentConfig|null>
 * @returns {Promise<void>}
 */
async function handleGroupChatMessage(groupId, topicId, userMessage, sendStreamChunkToRenderer, getAgentConfigById, options = {}) {
    const handoffOwner = crypto.randomUUID();
    console.log('[GroupChat] handleGroupChatMessage invoked.');
    const queueContext = createGroupQueueContext(groupId, topicId);
    console.log('[GroupChat] mainAppPaths:', mainAppPaths ? JSON.stringify(Object.keys(mainAppPaths)) : 'undefined/null');
    console.log('[GroupChat] typeof getAgentConfigById:', typeof getAgentConfigById);

    if (!mainAppPaths || !mainAppPaths.AGENT_GROUPS_DIR || !mainAppPaths.AGENT_DIR || !mainAppPaths.USER_DATA_DIR || typeof getAgentConfigById !== 'function') {
        console.error('[GroupChat] handleGroupChatMessage: Critical paths or getAgentConfigById not initialized properly.');
        console.error(`[GroupChat] Details - mainAppPaths keys: ${mainAppPaths ? Object.keys(mainAppPaths).join(', ') : 'N/A'}, AGENT_GROUPS_DIR exists: ${!!mainAppPaths?.AGENT_GROUPS_DIR}, AGENT_DIR exists: ${!!mainAppPaths?.AGENT_DIR}, USER_DATA_DIR exists: ${!!mainAppPaths?.USER_DATA_DIR}, getAgentConfigById is function: ${typeof getAgentConfigById === 'function'}`);
        if (typeof sendStreamChunkToRenderer === 'function') {
            sendStreamChunkToRenderer({ type: 'error', error: '群聊模块关键路径或依赖未正确初始化。', messageId: userMessage.id || Date.now(), context: { groupId, topicId, isGroupMessage: true } });
        }
        return;
    }

    const groupConfig = await getAgentGroupConfig(groupId);
    if (!groupConfig) {
        console.error(`[GroupChat] 未找到群组配置: ${groupId}`);
        if (typeof sendStreamChunkToRenderer === 'function') {
            sendStreamChunkToRenderer({ type: 'error', error: `未找到群组配置: ${groupId}`, messageId: userMessage.id || Date.now(), context: { groupId, topicId, isGroupMessage: true } });
        }
        return;
    }

    if (groupConfig.mode === 'game') {
        throw new Error('游戏会话请通过游戏界面提交操作与发言。');
    }
    const groupHistoryPath = path.join(mainAppPaths.USER_DATA_DIR, groupId, 'topics', topicId, 'history.json');
    if (!groupConfig.topics?.some(topic => topic.id === topicId)
        || !await fs.pathExists(groupHistoryPath)) {
        throw new Error('目标群聊话题或历史已不存在');
    }
    let groupHistory = await fs.readJson(groupHistoryPath);

    const globalVcpSettings = await getVcpGlobalSettings();
    const userNameForMessage = userMessage.name || globalVcpSettings.userName || '用户';

    // VCPChatTarven (高级回复) - 收集生效的群聊规则
    const conversationSnapshot = await require('../modules/services/conversationContext').resolve({ type: 'group', id: groupId });
    const tavernRules = conversationSnapshot.rules;



    // 确保 userMessage.content 是对象，并且 text 存在
    // userMessage.content.text is combinedTextContent (user input + non-image file texts)
    // userMessage.originalUserText is the raw user input
    const userOriginalTextForHistory = userMessage.originalUserText ||
                                     ((userMessage.content && typeof userMessage.content.text === 'string') ? userMessage.content.text : ''); // Fallback if originalUserText is somehow missing

    // userMessage.attachments from grouprenderer.js now contains full _fileManagerData
    let userMessageEntry = {
        role: 'user',
        name: userNameForMessage,
        content: userOriginalTextForHistory, // Store original user text in history
        attachments: userMessage.attachments || [], // Preserve full attachment info in history
        timestamp: Date.now(),
        id: userMessage.id || `msg_user_${Date.now()}`
        // We might want to store userMessage.content.text (combined) separately in history if needed for other features,
        // but for UI rendering and consistent history, originalUserText is better for the main 'content' field.
    };
    if (options.committedMessageId) {
        groupHistory = await readLatestGroupHistory(groupId, topicId);
        const committed = groupHistory.find(message => message.id === options.committedMessageId);
        if (!committed || !['user', 'assistant'].includes(committed.role)) {
            throw new Error('中央提交的群聊消息不存在或角色无效');
        }
        userMessageEntry = committed;
    } else {
        groupHistory = await appendGroupHistoryMessage(groupId, topicId, userMessageEntry);
    }
    // Only real human turns receive request-only user suffix rules.
    // Resolve committed identity first; external assistant messages stay assistant.
    if (userMessageEntry.role === 'user'
        && Array.isArray(tavernRules) && tavernRules.length > 0
        && typeof userMessage.content?.text === 'string') {
        userMessage.content.text = tavernEngine.applyUserSuffix(userMessage.content.text, tavernRules, 'group');
    }
    setGroupStreamCallback(groupId, topicId, sendStreamChunkToRenderer);

    // 获取所有成员的详细配置
    const memberAgentConfigs = {};
    for (const memberId of groupConfig.members) {
        const agentConfig = await getAgentConfigById(memberId); // 使用传入的函数获取Agent配置
        if (agentConfig && !agentConfig.error) {
            memberAgentConfigs[memberId] = agentConfig;
        } else {
            console.warn(`[GroupChat] 未找到或无法加载群成员 ${memberId} 的配置: ${agentConfig?.error}`);
        }
    }

    const activeMembers = groupConfig.members
        .map(id => memberAgentConfigs[id])
        .filter(Boolean); // 过滤掉未成功加载配置的成员

    const releaseUnusedAdmission = async () => {
        if (!options.admissionToken || !groupTopicAdmission) return;
        const result = await untilJournaled(groupTopicAdmission, () => groupTopicAdmission.release(
            getGroupHistoryDescriptor(groupId, topicId), options.admissionToken, { saved: true }));
        if (!result?.success) throw new Error(result?.code || 'Unused group lease release failed');
    };
    if (activeMembers.length === 0) {
        await releaseUnusedAdmission();
        console.log('[GroupChat] 群聊中没有可用的活跃成员。');
         if (typeof sendStreamChunkToRenderer === 'function') {
            sendStreamChunkToRenderer({ type: 'no_ai_response', message: '当前群聊没有可响应的AI成员。', messageId: userMessage.id, context: { groupId, topicId, isGroupMessage: true } });
        }
        return;
    }

    if (groupConfig.mode === 'jev') {
        const orchestrator = ensureJevSessionOrchestrator();
        const mentionedAgentIds = detectMentionedAgentIds(
            userOriginalTextForHistory,
            activeMembers
        );
        const notify = () => (userMessageEntry.role === 'user'
            ? orchestrator.notifyHumanMessage(groupId, topicId, userMessageEntry, mentionedAgentIds)
            : orchestrator.notifyExternalMessage(groupId, topicId));
        notify();
        while (orchestrator.getState(groupId, topicId).running) {
            if (!options.admissionToken) return;
            if ((await orchestrator.handoffAdmission(groupId, topicId, options.admissionToken)).accepted) return;
            // 上一轮正在停止或收尾，收尾会清掉它的队列：等它结束，再为这条消息另起一轮。
            await orchestrator.retire(groupId, topicId);
            notify();
        }
        const startResult = orchestrator.start(groupId, topicId, {
            trigger: userMessageEntry.role === 'user' ? 'user_message' : 'external_message',
            admissionToken: options.admissionToken || null
        });
        if (startResult.promise) await startResult.promise;
        return;
    }

    const runKey = getGroupQueueKey(groupId, topicId);
    const existingRun = ordinaryGroupRuns.get(runKey);
    if (options.admissionToken && existingRun) {
        if (await joinOrdinaryRun(existingRun, getGroupHistoryDescriptor(groupId, topicId), options.admissionToken)) return;
        groupHistory = await readLatestGroupHistory(groupId, topicId);
    }

    // 群聊引擎持有队列运行上下文；模式只通过统一接口读取中止状态。
    // 使用策略模式决定发言者
    let agentsToRespond = [];
    const modeHandler = CHAT_MODES[groupConfig.mode];
    if (modeHandler) {
        agentsToRespond = modeHandler.determineSpeakers(activeMembers, groupHistory, groupConfig, userMessageEntry, queueContext);
    } else {
        console.warn(`[GroupChat] 未知的群聊模式: ${groupConfig.mode}，不自动响应。`);
        agentsToRespond = [];
    }

    // 只有在 agentsToRespond 明确有内容时才继续自动发言流程
    // 在 invite_only 模式下，这个循环不会执行
    if (agentsToRespond.length > 0) {
        const stream = openGroupStream('message', sendStreamChunkToRenderer);
        sendStreamChunkToRenderer = stream.send;
        console.log(`[GroupChat] Agents to respond automatically: ${agentsToRespond.map(a => a.name).join(', ')}`);
        // The admission batch remains owned until the first speaker durably saves.
        const run = {
            handoffOwner, queueContext, token: options.admissionToken || null,
            barrier: null, accepting: true, stop: new AbortController(),
        };
        run.finished = new Promise(resolve => { run.finish = resolve; });
        if (ordinaryGroupRuns.has(runKey)) throw new Error('群聊发言队列已运行');
        ordinaryGroupRuns.set(runKey, run);
        try {
        // 按顺序让选中的 Agent 发言 (严格串行处理)
        for (const agentConfig of agentsToRespond) {
            // 中止作用于整组队列，而不只是当前正在流式输出的 Agent。
            if (queueContext.isAborted()) {
                console.log(`[GroupChat] Queue aborted; remaining speakers will not be scheduled for ${groupId}/${topicId}.`);
                break;
            }
            const agentId = agentConfig.id;
        const agentName = agentConfig.name || agentId; // 修复：如果名称丢失，回退到 agentId
        // 为每个Agent的响应生成唯一ID
        const messageIdForAgentResponse = `msg_group_${userMessage.id}_${agentId}_${Date.now()}`;

        // 重新从文件读取最新的历史记录，确保获取到上一个Agent的发言
        // 注意：如果Agent非常多且发言很快，频繁读写文件可能会有性能影响，
        // 但为了严格的上下文连续性，这是必要的。
        // 或者，在 handleGroupChatMessage 开始时读取一次，然后在此循环中仅更新内存中的 groupHistory 数组，
        // 并在每个 agent 发言完毕后，将该 agent 的发言追加到文件。
        // 当前的 groupHistory 是在函数开始时加载的，并在用户发言后追加了用户消息。
        // 我们将在每个 AI 发言后，将 AI 的回复也追加到这个内存中的 groupHistory，并写回文件。

        const admission = groupTopicAdmission;
        const admissionScope = getGroupHistoryDescriptor(groupId, topicId);
        while (run.barrier) await run.barrier;
        const admissionToken = run.token || crypto.randomUUID();
        run.token = null;
        run.speaking = true;
        let admissionDispatched = false;
        let admissionCommitted = false;
        if (admission) {
            try {
                await admission.acquireWhenIdle(admissionScope, admissionToken,
                    { handoffOwner, signal: run.stop.signal, timeoutMs: GROUP_TURN_WAIT_MS });
            } catch (error) {
                run.speaking = false;
                if (run.stop.signal.aborted) break;
                throw error;
            }
        }
        const persistAgentResponse = async (targetGroupId, targetTopicId, message) => {
            const terminal = admission
                ? { ...message, admissionToken, admissionTerminal: true }
                : message;
            const history = await saveGroupReply(stream, targetGroupId, targetTopicId, message, terminal);
            admissionCommitted = true;
            stream.saved(message);
            return history;
        };
        try {
        if (queueContext.isAborted()) break;
        groupHistory = await readLatestGroupHistory(groupId, topicId);

        // 1. 构建 SystemPrompt (基于当前 agentConfig 和 groupConfig)
        let combinedSystemPrompt = agentConfig.systemPrompt || `你是${agentName}。`;
        if (groupConfig.groupPrompt) {
            let groupPrompt = groupConfig.groupPrompt;
            // 处理 VCPChatGroupSessionWatcher 占位符
            if (groupPrompt.includes(GROUP_SESSION_WATCHER_PLACEHOLDER)) {
                const sessionWatcherInfo = await getGroupSessionWatcher(groupId, topicId);
                groupPrompt = groupPrompt.replace(new RegExp(GROUP_SESSION_WATCHER_PLACEHOLDER, 'g'), JSON.stringify(sessionWatcherInfo));
            }
            combinedSystemPrompt += `\n\n[群聊设定]:\n${groupPrompt}`;
        }

        // VCPChatTarven: 在系统提示词尾部追加 system_suffix 规则
        if (Array.isArray(tavernRules) && tavernRules.length > 0) {
            combinedSystemPrompt = tavernEngine.applySystemSuffix(combinedSystemPrompt, tavernRules, 'group');
        }
        // 最后展开工作区占位符，使 Tavern 预设规则中的占位符同样生效。
        combinedSystemPrompt = await expandWorkspacePlaceholdersInPrompt(combinedSystemPrompt, conversationSnapshot);

        // 2. 构建上下文结构 (每次循环都基于最新的 groupHistory)
        // 历史仍完整持久化；窗口仅限制本次发送给模型的最近楼层。
        const contextHistoryForAgent = selectGroupContextHistory(groupHistory, groupConfig);
        const contextForAgentPromises = contextHistoryForAgent.map(async msg => {
            const speakerName = msg.name || (msg.role === 'user' ? userNameForMessage : (memberAgentConfigs[msg.agentId]?.name || 'AI'));

            let textForAIContext;
            if (msg.id === userMessage.id && msg.role === 'user') {
                // This is the current user message being processed for the AI turn.
                // Use the combined text passed from grouprenderer (userMessage.content.text).
                textForAIContext = (userMessage.content && typeof userMessage.content.text === 'string')
                                   ? userMessage.content.text
                                   : '';

                if (textForAIContext.includes(CANVAS_PLACEHOLDER)) {
                    try {
                        const canvasData = await canvasHandlers.handleGetLatestCanvasContent();
                        if (canvasData && !canvasData.error) {
                            const formattedCanvasContent = `
[Canvas Content]
${canvasData.content || ''}
[Canvas Path]
${canvasData.path || 'No file path'}
[Canvas Errors]
${canvasData.errors || 'No errors'}
`;
                            textForAIContext = textForAIContext.replace(new RegExp(CANVAS_PLACEHOLDER, 'g'), formattedCanvasContent);
                        } else {
                            console.error("[GroupChat] Failed to get latest canvas content:", canvasData?.error);
                            textForAIContext = textForAIContext.replace(new RegExp(CANVAS_PLACEHOLDER, 'g'), '\n[Canvas content could not be loaded]\n');
                        }
                    } catch (error) {
                        // 这个catch块现在理论上不会因为handleGetLatestCanvasContent本身被触发，但保留以防万一
                        console.error("[GroupChat] Error processing canvas content:", error);
                        textForAIContext = textForAIContext.replace(new RegExp(CANVAS_PLACEHOLDER, 'g'), '\n[Error processing canvas content]\n');
                    }
                }
            } else {
                // This is a historical message. msg.content is now the original user text.
                // We need to reconstruct the text with appended file contents for the AI.
                textForAIContext = (typeof msg.content === 'string') ? msg.content : '';
                if (msg.attachments && msg.attachments.length > 0) {
                    for (const att of msg.attachments) {
                        if (att?.hiddenInContext === true) continue;
                        const fileManagerData = att && att._fileManagerData ? att._fileManagerData : {};
                        // 🟢 同步：多级路径探测。优先使用 internalPath (物理路径)
                        // 兼容上下文编辑/拖拽追加后附件元数据位于顶层，或 _fileManagerData 丢失的历史结构。
                        const effectiveType = fileManagerData.type || att?.type || '';
                        // 实时引用（工作区 / 笔记区 / 外部源文件）：重读最新状态快照并处理失踪/二进制兜底。
                        const isLiveRef = fileManagerData.isLiveReference === true || att?.isLiveReference === true;
                        const effectiveExtractedText = fileManagerData.extractedText || att?.extractedText || '';
                        const effectiveImageFrames = fileManagerData.imageFrames || att?.imageFrames;
                        const mergedLiveData = { ...att, ...fileManagerData, isLiveReference: isLiveRef };
                        const liveSnapshot = isLiveRef ? await fileManager.readLiveReferenceSnapshot(mergedLiveData) : null;
                        const effectiveInternalPath = fileManagerData.internalPath || att?.internalPath;
                        const filePathForContext = effectiveInternalPath ||
                                                   att?.localPath ||
                                                   att?.src ||
                                                   (att?.name || '未知文件');

                        if (isLiveRef) {
                            textForAIContext += `\n\n${fileManager.formatLiveReferenceContextBlock({
                                filePath: filePathForContext,
                                name: att?.name || fileManagerData.name || '未知文件',
                                data: mergedLiveData,
                                snapshot: liveSnapshot,
                                fallbackText: effectiveExtractedText,
                            })}`;
                        } else if (Array.isArray(effectiveImageFrames) && effectiveImageFrames.length > 0) {
                            textForAIContext += `\n\n[附加文件: ${filePathForContext} (扫描版/图像型PDF，已内联 ${effectiveImageFrames.length} 页多模态图像)]\n${effectiveExtractedText || ''}`;
                        } else if (typeof effectiveExtractedText === 'string' && effectiveExtractedText.trim() !== '') {
                            textForAIContext += `\n\n[附加文件: ${filePathForContext}]\n${effectiveExtractedText}\n[/附加文件结束: ${att?.name || '未知文件'}]`;
                        } else if (effectiveType.startsWith('audio/')) {
                            textForAIContext += `\n\n[附加音频: ${filePathForContext}]`;
                        } else if (effectiveType.startsWith('video/')) {
                            textForAIContext += `\n\n[附加视频: ${filePathForContext}]`;
                        } else if (effectiveType.startsWith('image/')) {
                             textForAIContext += `\n\n[附加图片: ${filePathForContext}]`;
                        } else if (effectiveType && !effectiveType.startsWith('image/')) {
                            textForAIContext += `\n\n[附加文件: ${filePathForContext} (无法预览文本内容)]`;
                        } else if (!att?._fileManagerData) {
                            console.warn(`[GroupChat Context] Historical message attachment for "${att?.name || '未知文件'}" is missing _fileManagerData. Text content cannot be appended.`);
                        }
                    }
                }
            }

            const contentWithSpeakerTag = textForAIContext.startsWith(`[${speakerName}的发言]`)
                ? textForAIContext : `[${speakerName}的发言]: ${textForAIContext}`;
            const vcpMessageContent = [{ type: 'text', text: contentWithSpeakerTag }];

            // Image handling: Iterate through attachments of the current message (msg)
            // msg.attachments contains _fileManagerData which has internalPath
            if (msg.attachments && msg.attachments.length > 0) {
                for (const att of msg.attachments) {
                    if (att?.hiddenInContext === true) continue;
                    const fileManagerData = att && att._fileManagerData ? att._fileManagerData : {};
                    const effectiveImageFrames = fileManagerData.imageFrames || att?.imageFrames;
                    if (Array.isArray(effectiveImageFrames) && effectiveImageFrames.length > 0) {
                        for (const frame of effectiveImageFrames) {
                            vcpMessageContent.push({
                                type: 'image_url',
                                image_url: { url: `data:image/jpeg;base64,${frame}` }
                            });
                        }
                        continue;
                    }
                    const effectiveType = fileManagerData.type || att?.type || '';
                    const effectiveInternalPath = fileManagerData.internalPath || att?.internalPath || att?.src || att?.localPath;
                    const isSupportedMediaType = effectiveType.startsWith('image/') || effectiveType.startsWith('audio/') || effectiveType.startsWith('video/');
                    if (effectiveType && isSupportedMediaType && effectiveInternalPath) {
                        try {
                            const result = await fileManager.getFileAsBase64(effectiveInternalPath);
                            if (result && result.success && result.base64Frames && result.base64Frames.length > 0) {
                                // 对于多帧的媒体（如GIF），我们这里只取第一帧给AI，以避免上下文过长。
                                // 未来可以根据模型能力进行优化。
                                vcpMessageContent.push({
                                    type: 'image_url',
                                    image_url: { url: `data:${effectiveType};base64,${result.base64Frames[0]}` }
                                });
                            } else {
                                console.warn(`[GroupChat] Failed to get base64 for media ${att?.name || fileManagerData.name || '未知文件'}: ${result?.error}`);
                            }
                        } catch (e) {
                            console.error(`[GroupChat] Error getting base64 for media ${att?.name || fileManagerData.name || '未知文件'} in context:`, e);
                        }
                    }
                }
            }

            return projectGroupFloor(msg, vcpMessageContent, speakerName, textForAIContext, attachTimestampMetaToVcpMessage);
        });

        const contextForAgent = await Promise.all(contextForAgentPromises);

        // 3. 构建 InvitePrompt
        let invitePromptContent = (groupConfig.invitePrompt || `[系统邀请指令:] 现在轮到你 {{VCPChatAgentName}} 发言了。`).replace(/{{VCPChatAgentName}}/g, agentName);

        let messagesForAI = [];
        if (combinedSystemPrompt.trim()) {
            messagesForAI.push({ role: 'system', content: combinedSystemPrompt });
        }
        messagesForAI.push(...contextForAgent);
        // 添加触发AI发言的模拟用户输入 (as text part of a content array)
        messagesForAI.push({ role: 'user', content: [{ type: 'text', text: invitePromptContent }], name: userNameForMessage });

        // VCPChatTarven: 应用 context_inject 规则（按深度插入消息，跳过 system）
        if (Array.isArray(tavernRules) && tavernRules.some(r => r.type === 'context_inject' && r.enabled !== false)) {
            const sysMsgs = messagesForAI.filter(m => m.role === 'system');
            const nonSysMsgs = messagesForAI.filter(m => m.role !== 'system');
            const injected = tavernEngine.applyContextInject(nonSysMsgs, tavernRules, 'group', {
                makeMessage: (role, text) => ({
                    role,
                    content: [{ type: 'text', text }]
                })
            });
            messagesForAI = [...sysMsgs, ...injected];
        }
        messagesForAI = messagesForAI.flat();
        // --- VCP Thought Chain Stripping ---
        try {
            // 默认不注入元思考链，除非明确开启
            if (globalVcpSettings.enableThoughtChainInjection !== true) {
                messagesForAI = messagesForAI.map(msg => {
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
                console.log(`[GroupChat ThoughtChain] Thought chains stripped from context`);
            }
        } catch (e) {
            console.error('[GroupChat ThoughtChain] Failed to strip thought chains:', e);
        }
        // --- End of Thought Chain Stripping ---

        // 添加净化器处理
        if (globalVcpSettings.enableContextSanitizer === true) {
            const sanitizerDepth = globalVcpSettings.contextSanitizerDepth !== undefined ? globalVcpSettings.contextSanitizerDepth : 2;
            console.log(`[GroupChat Context Sanitizer] Enabled with depth: ${sanitizerDepth}`);

            const systemMessages = messagesForAI.filter(m => m.role === 'system');
            const nonSystemMessages = messagesForAI.filter(m => m.role !== 'system');

            // 使用已加载的净化器，传入 enableThoughtChainInjection 参数
            const sanitizedNonSystemMessages = contextSanitizer.sanitizeMessages(
                nonSystemMessages,
                sanitizerDepth,
                globalVcpSettings.enableThoughtChainInjection === true
            );

            messagesForAI = [...systemMessages, ...sanitizedNonSystemMessages];

            console.log(`[GroupChat Context Sanitizer] Messages processed successfully`);
        }
        const modelResolution = resolveEffectiveModel(groupConfig, agentConfig);
        const agentStreamContext = buildGroupStreamContext({
            groupId,
            topicId,
            agentId,
            agentName,
            agentConfig
        });
        if (!globalVcpSettings.vcpUrl) {
            const errorMsg = `Agent ${agentName} (${agentId}) 无法响应：VCP URL 未配置。`;
            console.error(`[GroupChat] ${errorMsg}`);
            const errorResponse = buildGroupAssistantHistoryEntry({
                id: messageIdForAgentResponse,
                groupId,
                topicId,
                agentId,
                agentName,
                agentConfig,
                content: `[系统消息] ${errorMsg}`
            });
            groupHistory = await persistAgentResponse(groupId, topicId, errorResponse);
            if (typeof sendStreamChunkToRenderer === 'function') {
                sendStreamChunkToRenderer({ type: 'error', error: errorMsg, messageId: messageIdForAgentResponse, context: agentStreamContext });
            }
            continue; // 继续处理下一个需要发言的Agent
        }

        if (!modelResolution.effectiveModel) {
            const modelHint = modelResolution.usingUnifiedModel
                ? '已启用群组统一模型，但群组统一模型为空。'
                : '当前成员未配置模型。';
            const errorMsg = `Agent ${agentName} (${agentId}) 无法响应：${modelHint}`;
            console.error(`[GroupChat] ${errorMsg}`);
            const errorResponse = buildGroupAssistantHistoryEntry({
                id: messageIdForAgentResponse,
                groupId,
                topicId,
                agentId,
                agentName,
                agentConfig,
                content: `[系统消息] ${errorMsg}`
            });
            groupHistory = await persistAgentResponse(groupId, topicId, errorResponse);
            if (typeof sendStreamChunkToRenderer === 'function') {
                sendStreamChunkToRenderer({ type: 'error', error: errorMsg, messageId: messageIdForAgentResponse, context: agentStreamContext });
            }
            continue; // 继续处理下一个需要发言的Agent
        }

        try {
            if (queueContext.isAborted()) break;

            const modelConfigForAgent = {
                model: modelResolution.effectiveModel,
                temperature: parseFloat(agentConfig.temperature),
                max_tokens: agentConfig.maxOutputTokens ? parseInt(agentConfig.maxOutputTokens) : undefined,
                stream: agentConfig.streamOutput === true || String(agentConfig.streamOutput) === 'true'
            };

            // 响应头等待和流式块间空闲分别计时。
            const controller = new AbortController();
            let activeTimer = null;
            // 在发送 agent_thinking 之前注册活动控制器，消除 200ms 缓冲窗内点击中止报 Request not found 的竞态
            registerActiveGroupRequest(messageIdForAgentResponse, controller, groupId, topicId);

            // Send 'agent_thinking' event before VCP call for ALL agents
            console.log(`[GroupChat] Preparing to send 'agent_thinking' event for ${agentName} (msgId: ${messageIdForAgentResponse})`);
            if (typeof sendStreamChunkToRenderer === 'function') {
                sendStreamChunkToRenderer({
                    type: 'agent_thinking',
                    messageId: messageIdForAgentResponse,
                    context: agentStreamContext
                });
                console.log(`[GroupChat] 'agent_thinking' event sent for ${agentName}.`);
                // Short delay to allow renderer to process 'thinking' bubble
                await new Promise(resolve => setTimeout(resolve, 200));
                if (controller.signal.aborted || queueContext.isAborted()) {
                    activeRequestControllers.delete(messageIdForAgentResponse);
                    if (controller.signal.aborted) {
                        groupHistory = await persistAgentResponse(groupId, topicId, buildGroupAssistantHistoryEntry({
                            id: messageIdForAgentResponse,
                            groupId,
                            topicId,
                            agentId,
                            agentName,
                            agentConfig,
                            modelResolution,
                            model: modelConfigForAgent.model,
                            content: '',
                            interrupted: true,
                            finishReason: 'interrupted'
                        }));
                    }
                    sendStreamChunkToRenderer({
                        type: 'end',
                        error: controller.signal.aborted ? '用户中止' : '群聊队列已中止',
                        fullResponse: '',
                        messageId: messageIdForAgentResponse,
                        context: agentStreamContext,
                        interrupted: true,
                        queueInterrupted: !controller.signal.aborted
                    });
                    if (!controller.signal.aborted && typeof sendStreamChunkToRenderer === 'function') {
                        sendStreamChunkToRenderer({
                            type: 'remove_message',
                            messageId: messageIdForAgentResponse,
                            context: agentStreamContext
                        });
                    }
                    break;
                }
            } else {
                console.error(`[GroupChat] sendStreamChunkToRenderer is not a function when sending 'agent_thinking' for ${agentName}!`);
            }

            activeTimer = setTimeout(() => {
                console.warn(`[GroupChat] TTFT 超时 (${GROUP_TTFT_TIMEOUT_MS}ms) 未收到响应头，主动中止: ${agentName}`);
                controller.abort('ttft_timeout');
            }, GROUP_TTFT_TIMEOUT_MS);

            const trajectoryCall = beginTrajectoryCall({
                sessionKey: sessionKeyFromContext({ groupId, topicId }),
                requestId: messageIdForAgentResponse,
                source: sourceFromContext({ groupId, topicId, agentId, agentName, isGroupMessage: true }),
                model: modelConfigForAgent.model,
                params: { temperature: modelConfigForAgent.temperature, max_tokens: modelConfigForAgent.max_tokens, stream: modelConfigForAgent.stream },
                messages: messagesForAI
            });
            let response;
            try {
                admissionDispatched = true;
                response = await fetch(resolveGroupChatUrl(globalVcpSettings.vcpUrl, globalVcpSettings.enableVcpToolInjection), {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${globalVcpSettings.vcpApiKey}`
                    },
                    body: JSON.stringify(buildGroupRequestBody(messagesForAI, {
                        model: modelConfigForAgent.model,
                        temperature: modelConfigForAgent.temperature,
                        stream: modelConfigForAgent.stream
                    }, messageIdForAgentResponse, { groupId, topicId, agentId, agentName, isGroupMessage: true }, tavernRules)),
                    signal: controller.signal,
                    dispatcher: getChatStreamDispatcher({ hasBodyWatchdog: modelConfigForAgent.stream })
                });
            } catch (fetchError) {
                fetchError = normalizeGroupFetchError(fetchError, controller, GROUP_TTFT_TIMEOUT_MS);
                trajectoryCall.finish({ error: fetchError, aborted: controller.signal.aborted });
                clearTimeout(activeTimer);
                if (fetchError.name === 'AbortError') {
                    console.log(`[GroupChat] VCP fetch for ${agentName} was aborted before stream began.`);
                    groupHistory = await persistAgentResponse(groupId, topicId, buildGroupAssistantHistoryEntry({
                        id: messageIdForAgentResponse,
                        groupId,
                        topicId,
                        agentId,
                        agentName,
                        agentConfig,
                        modelResolution,
                        model: modelConfigForAgent.model,
                        content: '',
                        interrupted: true,
                        finishReason: 'interrupted'
                    }));
                    if (typeof sendStreamChunkToRenderer === 'function') {
                        sendStreamChunkToRenderer({ type: 'end', error: '用户中止', fullResponse: '', messageId: messageIdForAgentResponse, context: agentStreamContext, interrupted: true });
                    }
                    activeRequestControllers.delete(messageIdForAgentResponse);
                    continue;
                }
                throw fetchError;
            } finally {
                clearTimeout(activeTimer);
            }

            if (!response.ok) {
                const failure = await readGroupHttpError(response, controller);
                const errorMessageToPropagate = failure.error;
                console.error(`[GroupChat] VCP request failed for ${agentName}:`, failure.error);
                trajectoryCall.finish({ error: { name: 'HTTPError', message: failure.error } });
                const errorResponseEntry = buildGroupAssistantHistoryEntry({
                    id: messageIdForAgentResponse,
                    groupId,
                    topicId,
                    agentId,
                    agentName,
                    agentConfig,
                    modelResolution,
                    model: modelConfigForAgent.model,
                    content: `[System Message] ${errorMessageToPropagate}`
                });
                groupHistory = await persistAgentResponse(groupId, topicId, errorResponseEntry);

                if (typeof sendStreamChunkToRenderer === 'function') {
                    // Finalize the 'thinking' bubble with an error message
                    sendStreamChunkToRenderer({ type: 'end', ...failure, fullResponse: `[错误] ${errorMessageToPropagate}`, messageId: messageIdForAgentResponse, context: agentStreamContext });
                }
                activeRequestControllers.delete(messageIdForAgentResponse);
                continue; // Move to the next agent
            }

            if (modelConfigForAgent.stream) {
                // For streaming, now send the 'start' event to replace the 'thinking' bubble
                console.log(`[GroupChat] VCP Response: Starting stream for ${agentName} (msgId: ${messageIdForAgentResponse})`);
                if (typeof sendStreamChunkToRenderer === 'function') {
                    sendStreamChunkToRenderer({
                        type: 'start',
                        messageId: messageIdForAgentResponse,
                        context: {
                            groupId,
                            topicId,
                            agentId,
                            agentName,
                            avatarUrl: agentConfig.avatarUrl,
                            avatarColor: agentConfig.avatarCalculatedColor,
                            isGroupMessage: true
                        }
                    });
                }

                const reader = response.body.getReader();
                const decoder = new TextDecoder();

                // 启动阶段 2 块间流式看门狗 (Chunk Idle Watchdog)
                const resetIdleTimer = () => {
                    clearTimeout(activeTimer);
                    activeTimer = setTimeout(() => {
                        // 服务端在等用户审批工具调用时不发数据，这不是僵死
                        if (isWaitingForToolApproval(agentName)) { resetIdleTimer(); return; }
                        console.warn(`[GroupChat] 流式空闲超时：连续 ${GROUP_CHUNK_IDLE_TIMEOUT_MS}ms 无新数据，判定僵死主动熔断: ${agentName}`);
                        controller.abort('chunk_idle_timeout');
                    }, GROUP_CHUNK_IDLE_TIMEOUT_MS);
                };

                // This function will now be awaited
                async function processStreamForGroupAndUpdateHistory() {
                    const hosted = createGroupStreamHistory(stream.push);
                    let accumulatedResponse = "";
                    let buffer = '';
                    const stoppedEntry = () => buildGroupAssistantHistoryEntry({
                        id: messageIdForAgentResponse, groupId, topicId, agentId, agentName, agentConfig, modelResolution, model: modelConfigForAgent.model,
                        ...hosted.fields(), content: accumulatedResponse, interrupted: true, finishReason: 'interrupted'
                    });
                    activeRequestControllers.get(messageIdForAgentResponse).partial = stoppedEntry; // 见 partialReplies
                    try {
                        resetIdleTimer();
                        while (true) {
                            const { done, value } = await reader.read();
                            if (!done) resetIdleTimer();
                            buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
                            const lines = buffer.split('\n');
                            buffer = done ? '' : lines.pop();
                            for (const line of lines) {
                                if (line.startsWith('data: ')) {
                                    const jsonData = line.substring(5).trim();
                                    if (jsonData === '[DONE]') {
                                    trajectoryCall.finish();
                                        console.log(`[GroupChat] VCP stream explicit [DONE] for ${agentName} (msgId: ${messageIdForAgentResponse})`);
                                        const doneAiResponseEntry = { role: 'assistant', name: agentName, agentId: agentId, model: modelConfigForAgent.model, modelSource: modelResolution.usingUnifiedModel ? 'group_unified' : 'agent', content: accumulatedResponse, timestamp: Date.now(), id: messageIdForAgentResponse, isGroupMessage: true, groupId, topicId, avatarUrl: agentConfig.avatarUrl, avatarColor: agentConfig.avatarCalculatedColor };
                                        Object.assign(doneAiResponseEntry, hosted.fields());
                                        groupHistory = await persistAgentResponse(groupId, topicId, doneAiResponseEntry);
                                        if (typeof sendStreamChunkToRenderer === 'function') {
                                            sendStreamChunkToRenderer({ type: 'end', messageId: messageIdForAgentResponse, context: { groupId, topicId, agentId, agentName, isGroupMessage: true }, fullResponse: accumulatedResponse });
                                        }
                                        return;
                                    }
                                    try {
                                        const parsedChunk = JSON.parse(jsonData);
                                        const responseError = chatResponseError(parsedChunk);
                                        if (responseError) throw responseError;
                                        trajectoryCall.chunk(parsedChunk);

                                        const hasContent = hosted.push(parsedChunk);
                                        accumulatedResponse = hosted.text;

                                        // 总是发送chunk事件，即使没有新内容（保持流的连续性）
                                        if (typeof sendStreamChunkToRenderer === 'function') {
                                            sendStreamChunkToRenderer({
                                                type: 'data',
                                                chunk: parsedChunk,
                                                messageId: messageIdForAgentResponse,
                                                context: { groupId, topicId, agentId, agentName, isGroupMessage: true },
                                                hasContent: hasContent // 添加标志位，让前端知道是否有实际内容
                                            });
                                        }
                                    } catch (e) {
                                        if (e?.isChatResponseError) throw e;
                                        console.error(`[GroupChat] Failed to parse VCP stream chunk JSON for ${agentName}:`, e, 'Raw data:', jsonData);
                                        if (typeof sendStreamChunkToRenderer === 'function') {
                                            sendStreamChunkToRenderer({ type: 'data', chunk: { raw: jsonData, error: 'json_parse_error' }, messageId: messageIdForAgentResponse, context: { groupId, topicId, agentId, agentName, isGroupMessage: true } });
                                        }
                                    }
                                }
                            }
                            if (done) {
                                trajectoryCall.finish();
                                clearTimeout(activeTimer);
                                console.log(`[GroupChat] VCP stream ended for ${agentName} (msgId: ${messageIdForAgentResponse})`);
                                const finalAiResponseEntry = { role: 'assistant', name: agentName, agentId: agentId, model: modelConfigForAgent.model, modelSource: modelResolution.usingUnifiedModel ? 'group_unified' : 'agent', content: accumulatedResponse, timestamp: Date.now(), id: messageIdForAgentResponse, isGroupMessage: true, groupId, topicId, avatarUrl: agentConfig.avatarUrl, avatarColor: agentConfig.avatarCalculatedColor };
                                Object.assign(finalAiResponseEntry, hosted.fields());
                                groupHistory = await persistAgentResponse(groupId, topicId, finalAiResponseEntry);
                                if (typeof sendStreamChunkToRenderer === 'function') {
                                    sendStreamChunkToRenderer({ type: 'end', messageId: messageIdForAgentResponse, context: { groupId, topicId, agentId, agentName, isGroupMessage: true }, fullResponse: accumulatedResponse });
                                }
                                break;
                            }
                        }
                    } catch (streamError) {
                        if (streamError?.replyUnsaved) throw streamError;
                        trajectoryCall.finish({ error: streamError, aborted: streamError?.name === 'AbortError' });
                        if (streamError?.isChatResponseError) await reader.cancel().catch(() => {});
                        if (isWatchdogAbort(streamError, controller)) {
                            // 看门狗熔断：reader 抛出的是 abort 的字符串原因，没有 .message；已收到的内容（可能含已执行的工具调用和结果）要留下
                            console.warn(`[GroupChat] VCP stream for ${agentName} (msgId: ${messageIdForAgentResponse}) stopped by the idle watchdog.`);
                            const partialContent = withWatchdogNote(accumulatedResponse, GROUP_CHUNK_IDLE_TIMEOUT_MS);
                            const finalAiResponseEntry = buildGroupAssistantHistoryEntry({
                                id: messageIdForAgentResponse,
                                groupId,
                                topicId,
                                agentId,
                                agentName,
                                agentConfig,
                                modelResolution,
                                model: modelConfigForAgent.model,
                                ...hosted.fields(partialContent),
                                content: partialContent,
                                interrupted: true,
                                finishReason: 'interrupted'
                            });
                            groupHistory = await persistAgentResponse(groupId, topicId, finalAiResponseEntry);
                            if (typeof sendStreamChunkToRenderer === 'function') {
                                sendStreamChunkToRenderer({ type: 'end', messageId: messageIdForAgentResponse, context: agentStreamContext, fullResponse: partialContent, interrupted: true });
                            }
                        } else if (streamError.name === 'AbortError') {
                            console.log(`[GroupChat] VCP stream for ${agentName} (msgId: ${messageIdForAgentResponse}) was aborted by user.`);
                            // Even though it was aborted, we save the content received so far.
                            const finalAiResponseEntry = stoppedEntry();
                            groupHistory = await persistAgentResponse(groupId, topicId, finalAiResponseEntry);
                            if (typeof sendStreamChunkToRenderer === 'function') {
                                // Send 'end' event to finalize the UI with the partial content.
                                sendStreamChunkToRenderer({ type: 'end', messageId: messageIdForAgentResponse, context: agentStreamContext, fullResponse: accumulatedResponse, interrupted: true });
                            }
                        } else {
                            console.error(`[GroupChat] VCP stream reading error for ${agentName}:`, streamError);
                            const errorText = streamError.isChatResponseError
                                ? [accumulatedResponse, `[错误] ${streamError.message}`].filter(Boolean).join('\n\n')
                                : `[System Message] ${agentName} stream processing error: ${streamError.message}`;
                            const streamErrorResponseEntry = buildGroupAssistantHistoryEntry({
                                id: messageIdForAgentResponse,
                                groupId,
                                topicId,
                                agentId,
                                agentName,
                                agentConfig,
                                modelResolution,
                                model: modelConfigForAgent.model,
                                ...hosted.fields(errorText),
                                content: errorText
                            });
                            groupHistory = await persistAgentResponse(groupId, topicId, streamErrorResponseEntry);
                            if (typeof sendStreamChunkToRenderer === 'function') {
                                if (streamError.isChatResponseError) {
                                    sendStreamChunkToRenderer({ type: 'end', error: streamError.message, status: streamError.status, fullResponse: errorText, messageId: messageIdForAgentResponse, context: agentStreamContext });
                                } else {
                                    sendStreamChunkToRenderer({ type: 'error', error: `VCP stream reading error: ${streamError.message}`, messageId: messageIdForAgentResponse, context: agentStreamContext });
                                }
                            }
                        }
                    } finally {
                        clearTimeout(activeTimer);
                        reader.releaseLock();
                        activeRequestControllers.delete(messageIdForAgentResponse);
                        console.log(`[GroupChat] Active request controller removed for ${messageIdForAgentResponse}`);
                    }
                }
                await processStreamForGroupAndUpdateHistory();
            } else { // Non-streaming response
                console.log(`[GroupChat] VCP Response: Non-streaming for ${agentName}`);
                const vcpResponseJson = await response.json();
                trajectoryCall.finish({ response: vcpResponseJson });
                const aiResponseContent = vcpResponseJson.choices && vcpResponseJson.choices.length > 0 ? vcpResponseJson.choices[0].message.content : "[AI failed to generate a valid response]";

                const aiResponseEntry = { role: 'assistant', name: agentName, agentId: agentId, model: modelConfigForAgent.model, modelSource: modelResolution.usingUnifiedModel ? 'group_unified' : 'agent', content: aiResponseContent, timestamp: Date.now(), id: messageIdForAgentResponse, isGroupMessage: true, groupId, topicId, avatarUrl: agentConfig.avatarUrl, avatarColor: agentConfig.avatarCalculatedColor };
                groupHistory = await persistAgentResponse(groupId, topicId, aiResponseEntry);

                // Directly send the 'end' event. The 'thinking' placeholder already exists.
                // Directly send the 'full_response' event. The 'thinking' placeholder already exists.
                if (typeof sendStreamChunkToRenderer === 'function') {
                    sendStreamChunkToRenderer({
                        type: 'full_response',
                        messageId: messageIdForAgentResponse,
                        fullResponse: aiResponseContent,
                        context: agentStreamContext
                    });
                }
                activeRequestControllers.delete(messageIdForAgentResponse);
            }
        } catch (error) {
            if (error?.replyUnsaved) throw error;
            if (!(error instanceof Error)) error = new Error(getGroupErrorMessage(error), { cause: error });
            console.error(`[GroupChat] Error during response for Agent ${agentName}:`, error);
            const errorText = `[System Message] ${agentName} failed to respond: ${error.message}`;
            const errorResponse = buildGroupAssistantHistoryEntry({
                id: messageIdForAgentResponse,
                groupId,
                topicId,
                agentId,
                agentName,
                agentConfig,
                modelResolution,
                content: errorText
            });
            groupHistory = await persistAgentResponse(groupId, topicId, errorResponse);
            if (typeof sendStreamChunkToRenderer === 'function') {
                // Finalize the 'thinking' bubble with an error
                sendStreamChunkToRenderer({ type: 'end', error: error.message, fullResponse: errorText, messageId: messageIdForAgentResponse, context: agentStreamContext });
            }
            activeRequestControllers.delete(messageIdForAgentResponse);
        }
        } finally {
            activeRequestControllers.delete(messageIdForAgentResponse);
            run.speaking = false;
            if (admission) {
                if (!admissionDispatched || admissionCommitted) {
                    const released = await untilJournaled(admission,
                        () => admission.release(admissionScope, admissionToken, { saved: true }));
                    if (!released?.success) throw new Error(released?.code || 'Group lease release failed');
                } else {
                    const error = new Error('群聊请求已派发但终稿保存未确认，停止后续发言');
                    // 从第二位起用的是自己的 token，外层只认得请求的 token，要在这里收尾。
                    await admission.fail(admissionScope, admissionToken, error.message)
                        .catch(failure => console.error('[GroupChat] Failed turn journal unavailable:', failure));
                    throw error;
                }
            }
        }
        } // End of loop for agentsToRespond
        } finally {
            stream.close();
            run.accepting = false;
            await run.barrier;
            try {
                // 停止时还没派发的批次；别人寄存的由对方在 finished 之后收回。
                if (run.token && run.token === options.admissionToken) await releaseUnusedAdmission();
            } finally {
                if (ordinaryGroupRuns.get(runKey) === run) ordinaryGroupRuns.delete(runKey);
                run.finish();
            }
        }
    } else if (groupConfig.mode !== 'invite_only') { // 如果不是邀请模式，但也没有AI响应，也发送 no_ai_response
        console.log('[GroupChat] 根据群聊模式，没有 Agent 需要响应。');
        if (typeof sendStreamChunkToRenderer === 'function') {
            sendStreamChunkToRenderer({ type: 'no_ai_response', message: '当前没有AI需要发言。', messageId: userMessage.id, context: { groupId, topicId, isGroupMessage: true } });
        }
        // 即使没有AI响应，也可能需要总结话题（例如，用户连续发了几条消息）
    }


    if (agentsToRespond.length === 0) await releaseUnusedAdmission();

    // 队列中止后不再执行该轮的后置任务。
    if (queueContext.isAborted()) return;

    // 总结话题的逻辑现在移到函数末尾，无论是否有AI自动回复，都可能触发
    // （例如，用户发了多条消息，即使在邀请模式下没有AI回复，也可能达到总结条件）
    await maybeSummarizeGroupTopic(groupId, topicId);
}


/**
 * 新增：处理特定Agent被邀请发言的逻辑
 * @param {string} groupId - 群组ID
 * @param {string} topicId - 话题ID
 * @param {string} invitedAgentId - 被邀请发言的Agent ID
 * @param {function} sendStreamChunkToRenderer - 用于发送流式数据的回调函数
 * @param {function} getAgentConfigById - 用于根据Agent ID获取其完整配置的函数
 * @returns {Promise<void>}
 */
async function handleInviteAgentToSpeak(groupId, topicId, invitedAgentId, sendStreamChunkToRenderer, getAgentConfigById, options = {}) {
    const admissionQueueContext = createGroupQueueContext(groupId, topicId);
    const admission = groupTopicAdmission;
    const config = admission ? await getAgentGroupConfig(groupId) : null;
    if (!admission || config?.mode === 'game') {
        return handleInviteAgentToSpeakOwned(groupId, topicId, invitedAgentId, sendStreamChunkToRenderer, getAgentConfigById, options);
    }
    return withTopicGenerationLease({
        admission,
        scope: getGroupHistoryDescriptor(groupId, topicId),
        token: options.admissionToken || crypto.randomUUID(),
        wait: true,
        timeoutMs: GROUP_TURN_WAIT_MS,
        signal: options.signal,
        handoffOwner: options.handoffOwner,
        operation: lifecycle => {
            if (admissionQueueContext.isAborted() || options.signal?.aborted) return;
            return handleInviteAgentToSpeakOwned(
                groupId, topicId, invitedAgentId, sendStreamChunkToRenderer,
                getAgentConfigById, { ...options, admissionQueueContext, admissionLifecycle: lifecycle });
        },
    });
}

async function handleInviteAgentToSpeakOwned(groupId, topicId, invitedAgentId, sendStreamChunkToRenderer, getAgentConfigById, options = {}) {
    // 游戏决策不写群聊历史，也不面向主窗口。
    const isGame = typeof options.invitePrompt === 'string';
    const stream = openGroupStream(isGame ? 'game' : options.streamEntry || 'invite', sendStreamChunkToRenderer);
    try {
        return await runInvitedAgentTurn(groupId, topicId, invitedAgentId, stream.send, getAgentConfigById, options, stream);
    } finally {
        stream.close();
    }
}

async function runInvitedAgentTurn(groupId, topicId, invitedAgentId, sendStreamChunkToRenderer, getAgentConfigById, options, stream) {
    console.log(`[GroupChat] handleInviteAgentToSpeak invoked for agent ${invitedAgentId} in group ${groupId}, topic ${topicId}.`);
    const queueContext = options.admissionQueueContext || createGroupQueueContext(groupId, topicId);

    if (!mainAppPaths || !mainAppPaths.AGENT_GROUPS_DIR || !mainAppPaths.AGENT_DIR || !mainAppPaths.USER_DATA_DIR || typeof getAgentConfigById !== 'function') {
        console.error('[GroupChat] handleInviteAgentToSpeak: Critical paths or getAgentConfigById not initialized properly.');
        if (typeof sendStreamChunkToRenderer === 'function') {
            sendStreamChunkToRenderer({ type: 'error', error: '群聊模块关键路径或依赖未正确初始化 (邀请发言)。', context: { groupId, topicId, agentId: invitedAgentId, isGroupMessage: true } });
        }
        return;
    }

    const groupConfig = await getAgentGroupConfig(groupId);
    if (!groupConfig) {
        console.error(`[GroupChat] 未找到群组配置: ${groupId} (邀请发言)`);
        if (typeof sendStreamChunkToRenderer === 'function') {
            sendStreamChunkToRenderer({ type: 'error', error: `未找到群组配置: ${groupId}`, context: { groupId, topicId, agentId: invitedAgentId, isGroupMessage: true } });
        }
        return;
    }

    const agentConfig = await getAgentConfigById(invitedAgentId);
    if (!agentConfig || agentConfig.error) {
        console.error(`[GroupChat] 未找到或无法加载被邀请的群成员 ${invitedAgentId} 的配置: ${agentConfig?.error}`);
        if (typeof sendStreamChunkToRenderer === 'function') {
            sendStreamChunkToRenderer({ type: 'error', error: `未找到受邀Agent ${invitedAgentId} 的配置。`, context: { groupId, topicId, agentId: invitedAgentId, isGroupMessage: true } });
        }
        return;
    }

    const groupHistoryPath = path.join(mainAppPaths.USER_DATA_DIR, groupId, 'topics', topicId, 'history.json');
    if (!groupConfig.topics?.some(topic => topic.id === topicId)
        || !await fs.pathExists(groupHistoryPath)) {
        throw new Error('目标群聊话题或历史已不存在');
    }
    let groupHistory = await fs.readJson(groupHistoryPath);

    const globalVcpSettings = await getVcpGlobalSettings();
    const agentName = agentConfig.name || invitedAgentId; // 修复：如果名称丢失，回退到 invitedAgentId
    const messageIdForAgentResponse = `msg_group_invited_${groupId}_${topicId}_${invitedAgentId}_${Date.now()}`;

    // VCPChatTarven (高级回复) - 收集生效的群聊规则
    const conversationSnapshot = await require('../modules/services/conversationContext').resolve({ type: 'group', id: groupId });
    const tavernRulesInvite = conversationSnapshot.rules;

    // 1. 构建 SystemPrompt
    let combinedSystemPrompt = agentConfig.systemPrompt || `你是${agentName}。`;
    if (groupConfig.groupPrompt) {
        let groupPrompt = groupConfig.groupPrompt;
        // 处理 VCPChatGroupSessionWatcher 占位符
        if (groupPrompt.includes(GROUP_SESSION_WATCHER_PLACEHOLDER)) {
            const sessionWatcherInfo = await getGroupSessionWatcher(groupId, topicId);
            groupPrompt = groupPrompt.replace(new RegExp(GROUP_SESSION_WATCHER_PLACEHOLDER, 'g'), JSON.stringify(sessionWatcherInfo));
        }
        combinedSystemPrompt += `\n\n[群聊设定]:\n${groupPrompt}`;
    }

    if (groupConfig.mode === 'game') {
        const { GAME_SYSTEM_PROMPT, DOUDIZHU_SYSTEM_PROMPT } = require('./modes/gamePrompts');
        combinedSystemPrompt += `\n\n[游戏模式]:\n${GAME_SYSTEM_PROMPT}`;
        if (groupConfig.modeSettings?.game?.gameTypeId === 'doudizhu') {
            combinedSystemPrompt += `\n\n[斗地主规则]:\n${DOUDIZHU_SYSTEM_PROMPT}`;
        }
    }

    // VCPChatTarven: 在系统提示词尾部追加 system_suffix 规则
    if (Array.isArray(tavernRulesInvite) && tavernRulesInvite.length > 0) {
        combinedSystemPrompt = tavernEngine.applySystemSuffix(combinedSystemPrompt, tavernRulesInvite, 'group');
    }
    // 最后展开工作区占位符，使 Tavern 预设规则中的占位符同样生效。
    combinedSystemPrompt = await expandWorkspacePlaceholdersInPrompt(combinedSystemPrompt, conversationSnapshot);

    // 2. 构建上下文结构 (基于最新的 groupHistory)
    // 历史仍完整持久化；窗口仅限制本次发送给模型的最近楼层。
    // JEV 的 Agent 发言也通过邀请路径执行，因此自动继承该窗口。
    const contextHistoryForAgent = selectGroupContextHistory(groupHistory, groupConfig);
    const contextForAgentPromises = contextHistoryForAgent.map(async (msg, index, arr) => {
        const speakerName = msg.name || (msg.role === 'user' ? (globalVcpSettings.userName || '用户') : (msg.agentName || 'AI')); // Use msg.agentName if available for AI

        let textForAIContext = (typeof msg.content === 'string') ? msg.content : (msg.content?.text || '');

        // 检查当前消息是否为上下文中的最后一条用户消息
        const isLastUserMessageInContext = msg.role === 'user' && !arr.slice(index + 1).some(futureMsg => futureMsg.role === 'user');

        // 仅当是最后一条用户消息时，才解析Canvas占位符
        if (isLastUserMessageInContext && textForAIContext.includes(CANVAS_PLACEHOLDER)) {
            try {
                const canvasData = await canvasHandlers.handleGetLatestCanvasContent();
                if (canvasData && !canvasData.error) {
                    const formattedCanvasContent = `
[Canvas Content]
${canvasData.content || ''}
[Canvas Path]
${canvasData.path || 'No file path'}
[Canvas Errors]
${canvasData.errors || 'No errors'}
`;
                    textForAIContext = textForAIContext.replace(new RegExp(CANVAS_PLACEHOLDER, 'g'), formattedCanvasContent);
                } else {
                    console.error("[GroupChat Invite] Failed to get latest canvas content:", canvasData?.error);
                    textForAIContext = textForAIContext.replace(new RegExp(CANVAS_PLACEHOLDER, 'g'), '\n[Canvas content could not be loaded]\n');
                }
            } catch (error) {
                console.error("[GroupChat Invite] Error processing canvas content:", error);
                textForAIContext = textForAIContext.replace(new RegExp(CANVAS_PLACEHOLDER, 'g'), '\n[Error processing canvas content]\n');
            }
        }

        if (msg.attachments && msg.attachments.length > 0) {
            for (const att of msg.attachments) {
                if (att?.hiddenInContext === true) continue;
                const fileManagerData = att && att._fileManagerData ? att._fileManagerData : {};
                // 🟢 极其关键：直接强取物理路径，不给文件名回退的机会
                // 兼容上下文编辑/拖拽追加后附件元数据位于顶层，或 _fileManagerData 丢失的历史结构。
                const effectiveType = fileManagerData.type || att?.type || '';
                // 实时引用（工作区 / 笔记区 / 外部源文件）：重读最新状态快照并处理失踪/二进制兜底。
                const isLiveRef = fileManagerData.isLiveReference === true || att?.isLiveReference === true;
                const effectiveExtractedText = fileManagerData.extractedText || att?.extractedText || '';
                const effectiveImageFrames = fileManagerData.imageFrames || att?.imageFrames;
                const mergedLiveData = { ...att, ...fileManagerData, isLiveReference: isLiveRef };
                const liveSnapshot = isLiveRef ? await fileManager.readLiveReferenceSnapshot(mergedLiveData) : null;
                const effectiveInternalPath = fileManagerData.internalPath || att?.internalPath;
                const filePathForContext = effectiveInternalPath ||
                                           att?.localPath ||
                                           att?.src ||
                                           (att?.name || '未知文件');

                if (isLiveRef) {
                    textForAIContext += `\n\n${fileManager.formatLiveReferenceContextBlock({
                        filePath: filePathForContext,
                        name: att?.name || fileManagerData.name || '未知文件',
                        data: mergedLiveData,
                        snapshot: liveSnapshot,
                        fallbackText: effectiveExtractedText,
                    })}`;
                } else if (Array.isArray(effectiveImageFrames) && effectiveImageFrames.length > 0) {
                    textForAIContext += `\n\n[附加文件: ${filePathForContext} (扫描版/图像型PDF，已内联 ${effectiveImageFrames.length} 页多模态图像)]\n${effectiveExtractedText || ''}`;
                } else if (typeof effectiveExtractedText === 'string' && effectiveExtractedText.trim() !== '') {
                    textForAIContext += `\n\n[附加文件: ${filePathForContext}]\n${effectiveExtractedText}\n[/附加文件结束: ${att?.name || '未知文件'}]`;
                } else if (effectiveType.startsWith('audio/')) {
                    textForAIContext += `\n\n[附加音频: ${filePathForContext}]`;
                } else if (effectiveType.startsWith('video/')) {
                    textForAIContext += `\n\n[附加视频: ${filePathForContext}]`;
                } else if (effectiveType.startsWith('image/')) {
                     textForAIContext += `\n\n[附加图片: ${filePathForContext}]`;
                } else if (effectiveType && !effectiveType.startsWith('image/')) {
                    textForAIContext += `\n\n[附加文件: ${filePathForContext} (无法预览文本内容)]`;
                } else if (!att?._fileManagerData) {
                    console.warn(`[GroupChat Invite Context] Historical message attachment for "${att?.name || '未知文件'}" is missing _fileManagerData. Text content cannot be appended.`);
                }
            }
        }

        const contentWithSpeakerTag = textForAIContext.startsWith(`[${speakerName}的发言]`)
                ? textForAIContext : `[${speakerName}的发言]: ${textForAIContext}`;
        const vcpMessageContent = [{ type: 'text', text: contentWithSpeakerTag }];

        if (msg.attachments && msg.attachments.length > 0) {
            for (const att of msg.attachments) {
                if (att?.hiddenInContext === true) continue;
                const fileManagerData = att && att._fileManagerData ? att._fileManagerData : {};
                const effectiveImageFrames = fileManagerData.imageFrames || att?.imageFrames;
                if (Array.isArray(effectiveImageFrames) && effectiveImageFrames.length > 0) {
                    for (const frame of effectiveImageFrames) {
                        vcpMessageContent.push({
                            type: 'image_url',
                            image_url: { url: `data:image/jpeg;base64,${frame}` }
                        });
                    }
                    continue;
                }
                const effectiveType = fileManagerData.type || att?.type || '';
                const effectiveInternalPath = fileManagerData.internalPath || att?.internalPath || att?.src || att?.localPath;
                const isSupportedMediaType = effectiveType.startsWith('image/') || effectiveType.startsWith('audio/') || effectiveType.startsWith('video/');
                if (effectiveType && isSupportedMediaType && effectiveInternalPath) {
                    try {
                        const result = await fileManager.getFileAsBase64(effectiveInternalPath);
                        if (result && result.success && result.base64Frames && result.base64Frames.length > 0) {
                            vcpMessageContent.push({
                                type: 'image_url',
                                image_url: { url: `data:${effectiveType};base64,${result.base64Frames[0]}` }
                            });
                        } else {
                             console.warn(`[GroupChat Invite] Failed to get base64 for media ${att?.name || fileManagerData.name || '未知文件'}: ${result?.error}`);
                        }
                    } catch (e) {
                        console.error(`[GroupChat Invite] Error getting base64 for media ${att?.name || fileManagerData.name || '未知文件'} in context:`, e);
                    }
                }
            }
        }

        return projectGroupFloor(msg, vcpMessageContent, speakerName, textForAIContext, attachTimestampMetaToVcpMessage);
    });

    const contextForAgent = await Promise.all(contextForAgentPromises);

    // 3. 构建 InvitePrompt
    const gameRequest = groupConfig.mode === 'game';
    if (gameRequest && (typeof options.invitePrompt !== 'string' || !options.invitePrompt.trim())) {
        throw new Error('游戏决策只能由对局运行时提供私有邀请。');
    }
    let invitePromptContent = (gameRequest ? options.invitePrompt : (groupConfig.invitePrompt || `[系统邀请指令:] 现在轮到你 {{VCPChatAgentName}} 发言了。`)).replace(/{{VCPChatAgentName}}/g, agentName);
    const persistResponse = gameRequest
        ? async () => groupHistory
        : async (targetGroupId, targetTopicId, message) => {
            const token = options.admissionLifecycle?.token;
            const terminal = token
                ? { ...message, admissionToken: token, admissionTerminal: true }
                : message;
            const history = await saveGroupReply(stream, targetGroupId, targetTopicId, message, terminal);
            options.admissionLifecycle?.committed();
            stream.saved(message);
            return history;
        };

    let messagesForAI = [];
    if (combinedSystemPrompt.trim()) {
        messagesForAI.push({ role: 'system', content: combinedSystemPrompt });
    }
    messagesForAI.push(...contextForAgent);
    messagesForAI.push({ role: 'user', content: [{ type: 'text', text: invitePromptContent }], name: (globalVcpSettings.userName || '用户') }); // 模拟用户触发

    // VCPChatTarven: 应用 context_inject 规则（按深度插入消息，跳过 system）
    if (Array.isArray(tavernRulesInvite) && tavernRulesInvite.some(r => r.type === 'context_inject' && r.enabled !== false)) {
        const sysMsgs = messagesForAI.filter(m => m.role === 'system');
        const nonSysMsgs = messagesForAI.filter(m => m.role !== 'system');
        const injected = tavernEngine.applyContextInject(nonSysMsgs, tavernRulesInvite, 'group', {
            makeMessage: (role, text) => ({
                role,
                content: [{ type: 'text', text }]
            })
        });
        messagesForAI = [...sysMsgs, ...injected];
    }
    messagesForAI = messagesForAI.flat();
    // --- VCP Thought Chain Stripping ---
    try {
        // 默认不注入元思考链，除非明确开启
        if (globalVcpSettings.enableThoughtChainInjection !== true) {
            messagesForAI = messagesForAI.map(msg => {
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
            console.log(`[GroupChat Invite ThoughtChain] Thought chains stripped from context`);
        }
    } catch (e) {
        console.error('[GroupChat Invite ThoughtChain] Failed to strip thought chains:', e);
    }
    // --- End of Thought Chain Stripping ---

    // 添加净化器处理
    if (globalVcpSettings.enableContextSanitizer === true) {
        const sanitizerDepth = globalVcpSettings.contextSanitizerDepth !== undefined ? globalVcpSettings.contextSanitizerDepth : 2;
        console.log(`[GroupChat Context Sanitizer] Enabled with depth: ${sanitizerDepth}`);

        const systemMessages = messagesForAI.filter(m => m.role === 'system');
        const nonSystemMessages = messagesForAI.filter(m => m.role !== 'system');

        // 使用已加载的净化器，传入 enableThoughtChainInjection 参数
        const sanitizedNonSystemMessages = contextSanitizer.sanitizeMessages(
            nonSystemMessages,
            sanitizerDepth,
            globalVcpSettings.enableThoughtChainInjection === true
        );

        messagesForAI = [...systemMessages, ...sanitizedNonSystemMessages];

        console.log(`[GroupChat Context Sanitizer] Messages processed successfully`);
    }
    const modelResolution = resolveEffectiveModel(groupConfig, agentConfig);
    const invitedStreamContext = buildGroupStreamContext({
        groupId,
        topicId,
        agentId: invitedAgentId,
        agentName,
        agentConfig
    });
    let invitedTurnInterrupted = false;
    if (!globalVcpSettings.vcpUrl) {
        const errorMsg = `Agent ${agentName} (${invitedAgentId}) 无法响应（邀请）：VCP URL 未配置。`;
        console.error(`[GroupChat Invite] ${errorMsg}`);
        const errorResponse = buildGroupAssistantHistoryEntry({
            id: messageIdForAgentResponse,
            groupId,
            topicId,
            agentId: invitedAgentId,
            agentName,
            agentConfig,
            content: `[系统消息] ${errorMsg}`
        });
        groupHistory = await persistResponse(groupId, topicId, errorResponse);
        if (typeof sendStreamChunkToRenderer === 'function') {
            sendStreamChunkToRenderer({ type: 'error', error: errorMsg, messageId: messageIdForAgentResponse, context: invitedStreamContext });
        }
        return { interrupted: false, error: errorMsg };
    }

    if (!modelResolution.effectiveModel) {
        const modelHint = modelResolution.usingUnifiedModel
            ? '已启用群组统一模型，但群组统一模型为空。'
            : '当前成员未配置模型。';
        const errorMsg = `Agent ${agentName} (${invitedAgentId}) 无法响应（邀请）：${modelHint}`;
        console.error(`[GroupChat Invite] ${errorMsg}`);
        const errorResponse = buildGroupAssistantHistoryEntry({
            id: messageIdForAgentResponse,
            groupId,
            topicId,
            agentId: invitedAgentId,
            agentName,
            agentConfig,
            content: `[系统消息] ${errorMsg}`
        });
        groupHistory = await persistResponse(groupId, topicId, errorResponse);
        if (typeof sendStreamChunkToRenderer === 'function') {
            sendStreamChunkToRenderer({ type: 'error', error: errorMsg, messageId: messageIdForAgentResponse, context: invitedStreamContext });
        }
        return { interrupted: false, error: errorMsg };
    }

    try {
        if (queueContext.isAborted() || options.signal?.aborted) {
            return { interrupted: true };
        }

        const modelConfigForAgent = {
            model: modelResolution.effectiveModel,
            temperature: parseFloat(agentConfig.temperature),
            max_tokens: agentConfig.maxOutputTokens ? parseInt(agentConfig.maxOutputTokens) : undefined,
            stream: agentConfig.streamOutput === true || String(agentConfig.streamOutput) === 'true'
        };

        // 响应头等待和流式块间空闲分别计时。
        const controller = new AbortController();
        const abortFromSession = () => controller.abort();
        if (options.signal?.aborted) controller.abort();
        else options.signal?.addEventListener?.('abort', abortFromSession, { once: true });
        let activeTimer = null;
        registerActiveGroupRequest(messageIdForAgentResponse, controller, groupId, topicId);

        // Always send 'agent_thinking' before the fetch call
        if (typeof sendStreamChunkToRenderer === 'function') {
            sendStreamChunkToRenderer({
                type: 'agent_thinking',
                messageId: messageIdForAgentResponse,
                context: invitedStreamContext
            });
            await new Promise(resolve => setTimeout(resolve, 200)); // Give renderer time to create the bubble
            if (controller.signal.aborted || queueContext.isAborted()) {
                options.signal?.removeEventListener?.('abort', abortFromSession);
                activeRequestControllers.delete(messageIdForAgentResponse);
                if (controller.signal.aborted) {
                    groupHistory = await persistResponse(groupId, topicId, buildGroupAssistantHistoryEntry({
                        id: messageIdForAgentResponse,
                        groupId,
                        topicId,
                        agentId: invitedAgentId,
                        agentName,
                        agentConfig,
                        modelResolution,
                        model: modelConfigForAgent.model,
                        content: '',
                        interrupted: true,
                        finishReason: 'interrupted'
                    }));
                }
                sendStreamChunkToRenderer({
                    type: 'end',
                    error: controller.signal.aborted ? '用户中止' : '群聊队列已中止',
                    fullResponse: '',
                    messageId: messageIdForAgentResponse,
                    context: invitedStreamContext,
                    interrupted: true,
                    queueInterrupted: !controller.signal.aborted
                });
                if (!controller.signal.aborted) {
                    sendStreamChunkToRenderer({
                        type: 'remove_message',
                        messageId: messageIdForAgentResponse,
                        context: invitedStreamContext
                    });
                }
                return { interrupted: true };
            }
        }

        activeTimer = setTimeout(() => {
            console.warn(`[GroupChat Invite] TTFT 超时 (${GROUP_TTFT_TIMEOUT_MS}ms) 未收到响应头，主动中止: ${agentName}`);
            controller.abort('ttft_timeout');
        }, GROUP_TTFT_TIMEOUT_MS);

        const trajectoryCall = (gameRequest ? () => ({ chunk() {}, finish() {} }) : beginTrajectoryCall)({
            sessionKey: sessionKeyFromContext({ groupId, topicId }),
            requestId: messageIdForAgentResponse,
            source: sourceFromContext({ groupId, topicId, agentId: invitedAgentId, agentName, isGroupMessage: true }),
            model: modelConfigForAgent.model,
            params: { temperature: modelConfigForAgent.temperature, max_tokens: modelConfigForAgent.max_tokens, stream: modelConfigForAgent.stream },
            messages: messagesForAI
        });
        let response;
        try {
            options.admissionLifecycle?.dispatched();
            response = await fetch(resolveGroupChatUrl(globalVcpSettings.vcpUrl, globalVcpSettings.enableVcpToolInjection), {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${globalVcpSettings.vcpApiKey}`
                },
                body: JSON.stringify(buildGroupRequestBody(messagesForAI, {
                    model: modelConfigForAgent.model,
                    temperature: modelConfigForAgent.temperature,
                    stream: modelConfigForAgent.stream,
                    max_tokens: modelConfigForAgent.max_tokens
                }, messageIdForAgentResponse, { groupId, topicId, agentId: invitedAgentId, agentName, isGroupMessage: true }, gameRequest ? [] : tavernRulesInvite)),
                signal: controller.signal,
                dispatcher: getChatStreamDispatcher({ hasBodyWatchdog: modelConfigForAgent.stream })
            });
        } catch (fetchError) {
            fetchError = normalizeGroupFetchError(fetchError, controller, GROUP_TTFT_TIMEOUT_MS);
            trajectoryCall.finish({ error: fetchError, aborted: controller.signal.aborted });
            clearTimeout(activeTimer);
            if (fetchError.name === 'AbortError') {
                console.log(`[GroupChat Invite] VCP fetch for ${agentName} was aborted before stream began.`);
                groupHistory = await persistResponse(groupId, topicId, buildGroupAssistantHistoryEntry({
                    id: messageIdForAgentResponse,
                    groupId,
                    topicId,
                    agentId: invitedAgentId,
                    agentName,
                    agentConfig,
                    modelResolution,
                    model: modelConfigForAgent.model,
                    content: '',
                    interrupted: true,
                    finishReason: 'interrupted'
                }));
                if (typeof sendStreamChunkToRenderer === 'function') {
                    sendStreamChunkToRenderer({ type: 'end', error: '用户中止', fullResponse: '', messageId: messageIdForAgentResponse, context: invitedStreamContext, interrupted: true });
                }
                activeRequestControllers.delete(messageIdForAgentResponse);
                return { interrupted: true };
            }
            throw fetchError;
        } finally {
            clearTimeout(activeTimer);
            options.signal?.removeEventListener?.('abort', abortFromSession);
        }

        if (!response.ok) {
            const failure = await readGroupHttpError(response, controller);
            const errorMessageToPropagate = failure.error;
            console.error(`[GroupChat Invite] VCP request failed for ${agentName}:`, failure.error);
            trajectoryCall.finish({ error: { name: 'HTTPError', message: failure.error } });
            const errorResponseEntry = buildGroupAssistantHistoryEntry({
                id: messageIdForAgentResponse,
                groupId,
                topicId,
                agentId: invitedAgentId,
                agentName,
                agentConfig,
                modelResolution,
                model: modelConfigForAgent.model,
                content: `[System Message] ${errorMessageToPropagate}`
            });
            groupHistory = await persistResponse(groupId, topicId, errorResponseEntry);

            if (typeof sendStreamChunkToRenderer === 'function') {
                sendStreamChunkToRenderer({ type: 'end', ...failure, fullResponse: `[错误] ${errorMessageToPropagate}`, messageId: messageIdForAgentResponse, context: invitedStreamContext });
            }
            activeRequestControllers.delete(messageIdForAgentResponse);
            return { interrupted: false, ...failure };
        }

        if (modelConfigForAgent.stream) {
            // Send 'start' to replace 'thinking'
            if (typeof sendStreamChunkToRenderer === 'function') {
                sendStreamChunkToRenderer({
                    type: 'start',
                    messageId: messageIdForAgentResponse,
                    context: {
                        groupId,
                        topicId,
                        agentId: invitedAgentId,
                        agentName,
                        avatarUrl: agentConfig.avatarUrl,
                        avatarColor: agentConfig.avatarCalculatedColor,
                        isGroupMessage: true
                    }
                });
            }

            const reader = response.body.getReader();
            const decoder = new TextDecoder();

            // 启动阶段 2 块间流式看门狗 (Chunk Idle Watchdog) - Jev / 点名邀请
            const resetIdleTimer = () => {
                clearTimeout(activeTimer);
                activeTimer = setTimeout(() => {
                    if (isWaitingForToolApproval(agentName)) { resetIdleTimer(); return; }
                    console.warn(`[GroupChat Invite] 流式空闲超时：连续 ${GROUP_CHUNK_IDLE_TIMEOUT_MS}ms 无新数据，判定僵死主动熔断: ${agentName}`);
                    controller.abort('chunk_idle_timeout');
                }, GROUP_CHUNK_IDLE_TIMEOUT_MS);
            };

            async function processStreamForInvitedAgent() {
                const hosted = createGroupStreamHistory(stream.push);
                let accumulatedResponse = "";
                let buffer = '';
                const stoppedEntry = () => buildGroupAssistantHistoryEntry({
                    id: messageIdForAgentResponse, groupId, topicId, agentId: invitedAgentId, agentName, agentConfig, modelResolution, model: modelConfigForAgent.model,
                    ...hosted.fields(), content: accumulatedResponse, interrupted: true, finishReason: 'interrupted'
                });
                if (!gameRequest) activeRequestControllers.get(messageIdForAgentResponse).partial = stoppedEntry; // 见 partialReplies
                try {
                    resetIdleTimer();
                    while (true) {
                        const { done, value } = await reader.read();
                        if (!done) resetIdleTimer();
                        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
                        const lines = buffer.split('\n');
                        buffer = done ? '' : lines.pop();
                        for (const line of lines) {
                            if (line.startsWith('data: ')) {
                                const jsonData = line.substring(5).trim();
                                if (jsonData === '[DONE]') {
                                trajectoryCall.finish();
                                    const doneAiResponseEntry = { role: 'assistant', name: agentName, agentId: invitedAgentId, model: modelConfigForAgent.model, modelSource: modelResolution.usingUnifiedModel ? 'group_unified' : 'agent', content: accumulatedResponse, timestamp: Date.now(), id: messageIdForAgentResponse, isGroupMessage: true, groupId, topicId, avatarUrl: agentConfig.avatarUrl, avatarColor: agentConfig.avatarCalculatedColor };
                                    Object.assign(doneAiResponseEntry, hosted.fields());
                                    groupHistory = await persistResponse(groupId, topicId, doneAiResponseEntry);
                                    if (typeof sendStreamChunkToRenderer === 'function') {
                                        sendStreamChunkToRenderer({ type: 'end', messageId: messageIdForAgentResponse, context: { groupId, topicId, agentId: invitedAgentId, agentName, isGroupMessage: true }, fullResponse: accumulatedResponse });
                                    }
                                    return;
                                }
                                try {
                                    const parsedChunk = JSON.parse(jsonData);
                                    const responseError = chatResponseError(parsedChunk);
                                    if (responseError) throw responseError;
                                    trajectoryCall.chunk(parsedChunk);

                                    const hasContent = hosted.push(parsedChunk);
                                    accumulatedResponse = hosted.text;

                                    // 总是发送chunk事件，即使没有新内容（保持流的连续性）
                                    if (typeof sendStreamChunkToRenderer === 'function') {
                                        sendStreamChunkToRenderer({
                                            type: 'data',
                                            chunk: parsedChunk,
                                            messageId: messageIdForAgentResponse,
                                            context: { groupId, topicId, agentId: invitedAgentId, agentName, isGroupMessage: true },
                                            hasContent: hasContent // 添加标志位，让前端知道是否有实际内容
                                        });
                                    }
                                } catch (e) {
                                    if (e?.isChatResponseError) throw e;
                                    console.error(`[GroupChat Invite] Failed to parse VCP stream chunk JSON for ${agentName}:`, e, 'Raw data:', jsonData);
                                    // 添加错误chunk发送，保持一致性
                                    if (typeof sendStreamChunkToRenderer === 'function') {
                                        sendStreamChunkToRenderer({ type: 'data', chunk: { raw: jsonData, error: 'json_parse_error' }, messageId: messageIdForAgentResponse, context: { groupId, topicId, agentId: invitedAgentId, agentName, isGroupMessage: true } });
                                    }
                                }
                            }
                        }
                        if (done) {
                            trajectoryCall.finish();
                            clearTimeout(activeTimer);
                            const finalAiResponseEntry = { role: 'assistant', name: agentName, agentId: invitedAgentId, model: modelConfigForAgent.model, modelSource: modelResolution.usingUnifiedModel ? 'group_unified' : 'agent', content: accumulatedResponse, timestamp: Date.now(), id: messageIdForAgentResponse, isGroupMessage: true, groupId, topicId, avatarUrl: agentConfig.avatarUrl, avatarColor: agentConfig.avatarCalculatedColor };
                            Object.assign(finalAiResponseEntry, hosted.fields());
                            groupHistory = await persistResponse(groupId, topicId, finalAiResponseEntry);
                            if (typeof sendStreamChunkToRenderer === 'function') {
                                sendStreamChunkToRenderer({ type: 'end', messageId: messageIdForAgentResponse, context: { groupId, topicId, agentId: invitedAgentId, agentName, isGroupMessage: true }, fullResponse: accumulatedResponse });
                            }
                            break;
                        }
                    }
                } catch (streamError) {
                    if (streamError?.replyUnsaved) throw streamError;
                    trajectoryCall.finish({ error: streamError, aborted: streamError?.name === 'AbortError' });
                    if (streamError?.isChatResponseError) await reader.cancel().catch(() => {});
                    if (isWatchdogAbort(streamError, controller)) {
                        console.warn(`[GroupChat Invite] VCP stream for ${agentName} (msgId: ${messageIdForAgentResponse}) stopped by the idle watchdog.`);
                        const partialContent = withWatchdogNote(accumulatedResponse, GROUP_CHUNK_IDLE_TIMEOUT_MS);
                        invitedTurnInterrupted = true;
                        const finalAiResponseEntry = buildGroupAssistantHistoryEntry({
                            id: messageIdForAgentResponse,
                            groupId,
                            topicId,
                            agentId: invitedAgentId,
                            agentName,
                            agentConfig,
                            modelResolution,
                            model: modelConfigForAgent.model,
                            ...hosted.fields(partialContent),
                            content: partialContent,
                            interrupted: true,
                            finishReason: 'interrupted'
                        });
                        groupHistory = await persistResponse(groupId, topicId, finalAiResponseEntry);
                        if (typeof sendStreamChunkToRenderer === 'function') {
                            sendStreamChunkToRenderer({ type: 'end', messageId: messageIdForAgentResponse, context: invitedStreamContext, fullResponse: partialContent, interrupted: true });
                        }
                    } else if (streamError.name === 'AbortError') {
                        invitedTurnInterrupted = true;
                        console.log(`[GroupChat Invite] VCP stream for ${agentName} (msgId: ${messageIdForAgentResponse}) was aborted by user.`);
                        // Save the content received so far upon abortion.
                        const finalAiResponseEntry = stoppedEntry();
                        groupHistory = await persistResponse(groupId, topicId, finalAiResponseEntry);
                        if (typeof sendStreamChunkToRenderer === 'function') {
                            sendStreamChunkToRenderer({ type: 'end', messageId: messageIdForAgentResponse, context: invitedStreamContext, fullResponse: accumulatedResponse, interrupted: true });
                        }
                    } else {
                        console.error(`[GroupChat Invite] VCP stream reading error for ${agentName}:`, streamError);
                        const errorText = streamError.isChatResponseError
                            ? [accumulatedResponse, `[错误] ${streamError.message}`].filter(Boolean).join('\n\n')
                            : `[System Message] ${agentName} stream processing error (invite): ${streamError.message}`;
                        const streamErrorResponseEntry = buildGroupAssistantHistoryEntry({
                            id: messageIdForAgentResponse,
                            groupId,
                            topicId,
                            agentId: invitedAgentId,
                            agentName,
                            agentConfig,
                            modelResolution,
                            model: modelConfigForAgent.model,
                            ...hosted.fields(errorText),
                            content: errorText
                        });
                        groupHistory = await persistResponse(groupId, topicId, streamErrorResponseEntry);
                        if (streamError.isChatResponseError) {
                            const failure = { error: streamError.message, status: streamError.status };
                            if (typeof sendStreamChunkToRenderer === 'function') {
                                sendStreamChunkToRenderer({ type: 'end', ...failure, fullResponse: errorText, messageId: messageIdForAgentResponse, context: invitedStreamContext });
                            }
                            return failure;
                        }
                        if (typeof sendStreamChunkToRenderer === 'function') {
                            sendStreamChunkToRenderer({ type: 'error', error: `VCP stream reading error (invite): ${streamError.message}`, messageId: messageIdForAgentResponse, context: invitedStreamContext });
                        }
                    }
                } finally {
                    clearTimeout(activeTimer);
                    reader.releaseLock();
                    activeRequestControllers.delete(messageIdForAgentResponse);
                    console.log(`[GroupChat Invite] Active request controller removed for ${messageIdForAgentResponse}`);
                }
            }
            const failure = await processStreamForInvitedAgent();
            if (failure) return { interrupted: false, ...failure };
        } else { // Non-streaming response
            const vcpResponseJson = await response.json();
            trajectoryCall.finish({ response: vcpResponseJson });
            const aiResponseContent = vcpResponseJson.choices && vcpResponseJson.choices.length > 0 ? vcpResponseJson.choices[0].message.content : "[AI failed to generate a valid response (invite)]";

            const aiResponseEntry = { role: 'assistant', name: agentName, agentId: invitedAgentId, model: modelConfigForAgent.model, modelSource: modelResolution.usingUnifiedModel ? 'group_unified' : 'agent', content: aiResponseContent, timestamp: Date.now(), id: messageIdForAgentResponse, isGroupMessage: true, groupId, topicId, avatarUrl: agentConfig.avatarUrl, avatarColor: agentConfig.avatarCalculatedColor };
            groupHistory = await persistResponse(groupId, topicId, aiResponseEntry);

            if (typeof sendStreamChunkToRenderer === 'function') {
                sendStreamChunkToRenderer({
                    type: 'full_response',
                    messageId: messageIdForAgentResponse,
                    fullResponse: aiResponseContent,
                    context: invitedStreamContext
                });
            }
            activeRequestControllers.delete(messageIdForAgentResponse);
        }

    } catch (error) {
        if (error?.replyUnsaved) throw error;
        if (!(error instanceof Error)) error = new Error(getGroupErrorMessage(error), { cause: error });
        console.error(`[GroupChat Invite] Error responding for agent ${agentName}:`, error);
        const errorText = `[System Message] ${agentName} failed to respond (invite): ${error.message}`;
        const errorResponse = buildGroupAssistantHistoryEntry({
            id: messageIdForAgentResponse,
            groupId,
            topicId,
            agentId: invitedAgentId,
            agentName,
            agentConfig,
            modelResolution,
            content: errorText
        });
        groupHistory = await persistResponse(groupId, topicId, errorResponse);
        if (typeof sendStreamChunkToRenderer === 'function') {
            sendStreamChunkToRenderer({ type: 'end', error: error.message, fullResponse: errorText, messageId: messageIdForAgentResponse, context: invitedStreamContext });
        }
    } finally {
        activeRequestControllers.delete(messageIdForAgentResponse); // 终稿保存失败时也要摘掉，否则一直算在生成
    }

    if (gameRequest || options.skipSummary === true || invitedTurnInterrupted || queueContext.isAborted()) {
        return { interrupted: invitedTurnInterrupted };
    }

    // 邀请发言后也尝试总结话题
    await maybeSummarizeGroupTopic(groupId, topicId);
    return { interrupted: false };
}

// cleanSummarizedTitle, triggerTopicSummarizationIfNeeded, determineNatureRandomSpeakers
// 已模块化至 Groupmodules/topicTitleManager.js 和 Groupmodules/modes/ 目录



/**
 * 保存 AgentGroup 的头像
 * @param {string} groupId
 * @param {object} avatarData - { name: 'avatar.png', type: 'image/png', buffer: ArrayBuffer }
 * @returns {Promise<object>}
 */
function saveAgentGroupAvatar(groupId, avatarData) {
    return runGroupConfigOperation(groupId, () => saveAgentGroupAvatarUnlocked(groupId, avatarData));
}
async function saveAgentGroupAvatarUnlocked(groupId, avatarData) {
    if (!mainAppPaths.AGENT_GROUPS_DIR) {
        return { success: false, error: 'GroupChat module paths not initialized.' };
    }
    try {
        if (!avatarData || !avatarData.name || !avatarData.buffer) {
            return { success: false, error: '无效的头像数据。' };
        }
        const groupDir = path.join(mainAppPaths.AGENT_GROUPS_DIR, groupId);
        if (!await fs.pathExists(path.join(groupDir, 'config.json'))) {
            return { success: false, error: '群配置不存在或已删除' };
        }

        const allowedExtensions = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];
        let newExt = path.extname(avatarData.name).toLowerCase();
        if (!allowedExtensions.includes(newExt)) {
            if (avatarData.type === 'image/png') newExt = '.png';
            else if (avatarData.type === 'image/jpeg') newExt = '.jpg';
            else if (avatarData.type === 'image/gif') newExt = '.gif';
            else if (avatarData.type === 'image/webp') newExt = '.webp';
            else newExt = '.png';
        }

        for (const ext of allowedExtensions) {
            const oldAvatarPath = path.join(groupDir, `avatar${ext}`);
            if (await fs.pathExists(oldAvatarPath)) {
                await fs.remove(oldAvatarPath);
            }
        }

        const newAvatarFileName = `avatar${newExt}`;
        const newAvatarPath = path.join(groupDir, newAvatarFileName);
        const nodeBuffer = Buffer.from(avatarData.buffer);
        await fs.writeFile(newAvatarPath, nodeBuffer);

        const configPath = path.join(groupDir, 'config.json');
        let config = {};
        if (await fs.pathExists(configPath)) {
            config = await fs.readJson(configPath);
        }
        config.avatar = newAvatarFileName; // 保存文件名
        // avatarCalculatedColor 通常由前端计算后通过 saveAgentGroupConfig 保存，这里不直接修改
        await fs.writeJson(configPath, config, { spaces: 2 });

        console.log(`[GroupChat] AgentGroup ${groupId} 头像已保存: ${newAvatarPath}`);
        return { success: true, avatarFileName: newAvatarFileName, avatarUrl: `file://${newAvatarPath}?t=${Date.now()}` };
    } catch (error) {
        console.error(`[GroupChat] 保存 AgentGroup ${groupId} 头像失败:`, error);
        return { success: false, error: error.message };
    }
}

// --- Group Topic Management (与Agent topics类似) ---
async function getGroupTopics(groupId, searchTerm = '') {
    const groupConfig = await getAgentGroupConfig(groupId);
    if (!groupConfig) {
        return { error: `Group ${groupId} not found.` };
    }

    let topics = groupConfig.topics && Array.isArray(groupConfig.topics)
                 ? groupConfig.topics
                 : [];

    if (topics.length === 0 && !searchTerm && groupConfig.topicLibraryIntentionalEmpty !== true) {
        const defaultTopic = { id: `group_topic_${Date.now()}`, name: "主要群聊", createdAt: Date.now() };
        topics.push(defaultTopic);
        // Optionally save this default topic back to config if it was truly missing
        const updatedConfig = { ...groupConfig, topics: topics };
        await saveAgentGroupConfig(groupId, updatedConfig);
    }

    if (searchTerm) {
        topics = topics.filter(topic =>
            topic.name.toLowerCase().includes(searchTerm.toLowerCase())
        );
    }

    return topics;
}

function createNewTopicForGroup(groupId, topicName) {
    return runGroupConfigOperation(groupId, () => createNewTopicForGroupUnlocked(groupId, topicName));
}
async function createNewTopicForGroupUnlocked(groupId, topicName) {
    let groupConfig = await getAgentGroupConfig(groupId);
    if (!groupConfig) return { success: false, error: `Group ${groupId} not found.` };

    if (!Array.isArray(groupConfig.topics)) groupConfig.topics = [];

    const newTopicId = `group_topic_${Date.now()}`;
    const newTopic = { id: newTopicId, name: topicName || `新话题 ${groupConfig.topics.length + 1}`, createdAt: Date.now() };
    groupConfig.topics.unshift(newTopic);

    // 直接传递需要更新的部分给 saveAgentGroupConfig
    const result = await saveAgentGroupConfigUnlocked(groupId, { topics: groupConfig.topics });
    if (!result.success) return { success: false, error: result.error };

    const topicHistoryDir = path.join(mainAppPaths.USER_DATA_DIR, groupId, 'topics', newTopicId);
    await fs.ensureDir(topicHistoryDir);
    await fs.writeJson(path.join(topicHistoryDir, 'history.json'), [], { spaces: 2 });

    return { success: true, topicId: newTopicId, topicName: newTopic.name, topics: result.agentGroup.topics };
}

function deleteGroupTopic(groupId, topicIdToDelete) {
    return runGroupConfigOperation(groupId, () => deleteGroupTopicUnlocked(groupId, topicIdToDelete));
}
async function deleteGroupTopicUnlocked(groupId, topicIdToDelete) {
    let groupConfig = await getAgentGroupConfig(groupId);
    if (!groupConfig || !Array.isArray(groupConfig.topics)) {
        return { success: false, error: `Group ${groupId} or its topics not found.` };
    }

    const initialTopicCount = groupConfig.topics.length;
    groupConfig.topics = groupConfig.topics.filter(topic => topic.id !== topicIdToDelete);

    if (groupConfig.topics.length === initialTopicCount && initialTopicCount > 0) { // 确保真的有话题被删，且不是因为原本就空
        return { success: false, error: `Topic ID ${topicIdToDelete} not found in group ${groupId}.` };
    }

    if (groupConfig.topics.length === 0) {
        const defaultTopic = { id: `group_topic_${Date.now()}`, name: "主要群聊", createdAt: Date.now() };
        groupConfig.topics.push(defaultTopic);
        const defaultTopicHistoryDir = path.join(mainAppPaths.USER_DATA_DIR, groupId, 'topics', defaultTopic.id);
        await fs.ensureDir(defaultTopicHistoryDir);
        await fs.writeJson(path.join(defaultTopicHistoryDir, 'history.json'), [], { spaces: 2 });
    }

    const result = await saveAgentGroupConfigUnlocked(groupId, { topics: groupConfig.topics });
    if (!result.success) return { success: false, error: result.error };

    const topicDataDir = path.join(mainAppPaths.USER_DATA_DIR, groupId, 'topics', topicIdToDelete);
    const removeHistory = () => fs.remove(topicDataDir);
    if (groupHistoryMutationQueue) {
        const desc = getGroupHistoryDescriptor(groupId, topicIdToDelete);
        await groupHistoryMutationQueue.run(desc, removeHistory);
        groupHistoryMutationQueue.invalidateCache?.(desc);
        groupHistoryMutationQueue.topicDeleted?.(desc);
    } else {
        await removeHistory();
    }

    return { success: true, remainingTopics: result.agentGroup.topics };
}

async function regenerateGroupTopicTitle(groupId, topicId) {
    if (!groupId || !topicId) {
        return { success: false, error: '群组ID或话题ID不能为空。' };
    }

    try {
        const groupConfig = await getAgentGroupConfig(groupId);
        const topic = groupConfig?.topics?.find(candidate => candidate.id === topicId);
        if (!topic) {
            return { success: false, error: `未找到群组话题 ${topicId}。` };
        }

        const groupHistory = await getGroupChatHistory(groupId, topicId);
        const effectiveMessageCount = Array.isArray(groupHistory)
            ? groupHistory.filter(message => message && message.role !== 'system' && message.isThinking !== true).length
            : 0;
        if (effectiveMessageCount === 0) {
            return { success: false, error: '该话题还没有可用于生成标题的对话。' };
        }

        const globalVcpSettings = await getVcpGlobalSettings();
        if (!globalVcpSettings.vcpUrl) {
            return { success: false, error: '请先在全局设置中配置 VCP 服务器 URL。' };
        }

        const newTitle = await topicTitleManager.generateTitleForHistory(groupHistory, globalVcpSettings, { groupId, topicId });
        if (!newTitle) {
            return { success: false, error: 'AI 未能生成有效的话题标题。' };
        }

        const saveResult = await saveGroupTopicTitle(groupId, topicId, newTitle);
        if (!saveResult.success) return saveResult;

        return {
            success: true,
            newTitle,
            topics: saveResult.topics,
            sourceMessageCount: Math.min(effectiveMessageCount, topicTitleManager.MIN_MESSAGES_FOR_SUMMARY)
        };
    } catch (error) {
        console.error(`[GroupChat] 重新生成群组话题 ${topicId} 标题失败:`, error);
        return { success: false, error: error.message };
    }
}

async function saveGroupTopicTitle(groupId, topicId, newTitle, options = {}) {
    return runGroupConfigOperation(groupId, async () => {
        const groupConfig = await getAgentGroupConfig(groupId);
        if (!groupConfig || groupConfig.error || !Array.isArray(groupConfig.topics)) {
            return { success: false, error: groupConfig?.error || `Group ${groupId} or its topics not found.` };
        }
        const topicIndex = groupConfig.topics.findIndex(t => t.id === topicId);
        if (topicIndex === -1) {
            return { success: false, error: `Topic ID ${topicId} not found in group ${groupId}.` };
        }
        if (options.onlyIfDefault === true && typeof topicTitleManager.isDefaultTopicTitle === 'function') {
            if (!topicTitleManager.isDefaultTopicTitle(groupConfig.topics[topicIndex].name)) {
                return { success: false, skipped: true, topics: groupConfig.topics };
            }
        }
        const nextTopics = groupConfig.topics.map((topic, index) => (
            index === topicIndex ? { ...topic, name: newTitle } : topic
        ));
        const result = await saveAgentGroupConfigUnlocked(groupId, {
            topics: nextTopics,
            conversationOverrides: groupConfig.conversationOverrides
        });
        return result.success ? { success: true, topics: result.agentGroup.topics } : { success: false, error: result.error };
    });
}

async function getGroupChatHistory(groupId, topicId) {
    if (!mainAppPaths.USER_DATA_DIR) return { error: "Paths not initialized" };
    if (groupHistoryMutationQueue?.readCached) {
        try {
            return await groupHistoryMutationQueue.readCached(
                { itemId: groupId, itemType: 'group', topicId },
                { clone: true }
            );
        } catch (e) {
            return [];
        }
    }
    const historyFile = path.join(mainAppPaths.USER_DATA_DIR, groupId, 'topics', topicId, 'history.json');
    if (await fs.pathExists(historyFile)) {
        try {
            return await fs.readJson(historyFile);
        } catch (e) {
            // console.error(`[GroupChat] Error reading or parsing history for ${groupId}/${topicId}:`, e); // 根据用户要求移除此报错
            // If reading or parsing fails, treat it as an empty history to avoid blocking the chat.
            return [];
        }
    }
    return []; // Return empty array if no history
}


/**
 * Redo owns the topic before deleting the old response and keeps the same
 * lifecycle through generation. Never replace a history snapshot read earlier.
 */
async function redoGroupChatMessage(groupId, topicId, messageIdToDelete, agentIdToReInvite, sendStreamChunkToRenderer, getAgentConfigById) {
    const queueContext = createGroupQueueContext(groupId, topicId);
    const groupConfig = await getAgentGroupConfig(groupId);
    if (groupConfig?.mode === 'game') {
        throw new Error('已提交游戏事件不能通过聊天redo删除或重演。');
    }
    const admission = groupTopicAdmission;
    const scope = getGroupHistoryDescriptor(groupId, topicId);
    const operation = async lifecycle => {
        if (queueContext.isAborted()) return;
        const historyPath = path.join(mainAppPaths.USER_DATA_DIR, groupId, 'topics', topicId, 'history.json');
        if (!await fs.pathExists(historyPath)) throw new Error('无法重新回复：找不到历史记录文件。');
        const agent = await getAgentConfigById(agentIdToReInvite);
        if (!groupConfig || !groupConfig.members?.includes(agentIdToReInvite) || !agent || agent.error) {
            throw new Error('无法重新回复：受邀群成员不存在或配置无效。');
        }
        let removed = false;
        const removeTarget = history => {
            const target = history.find(message => message.id === messageIdToDelete);
            if (!target) return history;
            if (target.role !== 'assistant' || target.agentId !== agentIdToReInvite) {
                throw new Error('只能重做指定群成员的 assistant 回复。');
            }
            removed = true;
            return history.filter(message => message.id !== messageIdToDelete);
        };
        if (groupHistoryMutationQueue) {
            await groupHistoryMutationQueue.mutate(scope, async history => {
                if (!await fs.pathExists(historyPath)) throw new Error('目标话题历史已不存在');
                return removeTarget(history);
            }, { requireExisting: true });
        } else {
            if (admission) throw new Error('中央群聊重做缺少共享历史队列');
            const history = removeTarget(await fs.readJson(historyPath));
            if (removed) await fs.writeJson(historyPath, history, { spaces: 2 });
        }
        if (!removed) return;
        sendStreamChunkToRenderer?.({
            type: 'remove_message', messageId: messageIdToDelete,
            context: { groupId, topicId, isGroupMessage: true },
        });
        return handleInviteAgentToSpeakOwned(
            groupId, topicId, agentIdToReInvite, sendStreamChunkToRenderer,
            getAgentConfigById, {
                admissionQueueContext: queueContext,
                admissionLifecycle: lifecycle,
                streamEntry: 'redo',
            });
    };
    if (!admission) return operation(null);
    return withTopicGenerationLease({
        admission, scope, token: crypto.randomUUID(), wait: true, timeoutMs: GROUP_TURN_WAIT_MS, operation,
    });
}


/**
 * 主动中断当前群聊请求，同时取消该话题停止边界前的后续队列。
 * @param {string} messageId - 要中断的消息的 ID
 * @returns {{success: boolean, error?: string}}
 */
async function stopGroupQueueAfterCurrentAbort(groupId, topicId, abortedMessageId) {
    if (!groupId || !topicId) return;
    const admissionCancellation = groupTopicAdmission?.cancelPending(
        getGroupHistoryDescriptor(groupId, topicId)
    );
    const queueKey = getGroupQueueKey(groupId, topicId);
    groupQueueCancellationVersions.set(
        queueKey,
        (groupQueueCancellationVersions.get(queueKey) || 0) + 1
    );
    const jevInterruption = jevSessionOrchestrator
        ? jevSessionOrchestrator.interrupt(groupId, topicId, {
            abortCurrent: true,
            abortedMessageId
        })
        : Promise.resolve();
    await Promise.all([admissionCancellation, jevInterruption]);
}

async function interruptGroupRequest(messageId) {
    const request = activeRequestControllers.get(messageId);
    if (!request) {
        console.warn(`[GroupChat] Could not find active request controller for messageId to interrupt: ${messageId}`);
        return { success: false, error: 'Request not found or already completed.' };
    }

    console.log(`[GroupChat] Interrupting local request for messageId: ${messageId}`);
    const { groupId, topicId } = request;
    // 先触发本地 Abort，再以 abortCurrent=true 通知队列与 JEV 编排器，避免误报 currentReplyContinues=true
    request.controller.abort();
    await Promise.all([
        stopGroupQueueAfterCurrentAbort(groupId, topicId, messageId),
        sendRemoteGroupInterrupt(messageId)
    ]);
    return { success: true, message: 'Interrupt signal sent locally and remote request attempted.' };
}

/**
 * 中止指定群组话题的整组发言队列。
 * 当前活动请求会被取消，尚未启动的模式发言者会由队列上下文阻止调度。
 */
async function startJevGroupChat(groupId, topicId, sendStreamChunkToRenderer) {
    const groupConfig = await getAgentGroupConfig(groupId);
    if (!groupConfig || groupConfig.mode !== 'jev') {
        return { success: false, error: '当前群组未启用 JEV 群聊模式。' };
    }
    setGroupStreamCallback(groupId, topicId, sendStreamChunkToRenderer);
    const result = ensureJevSessionOrchestrator().startRandomOpening(groupId, topicId);
    return {
        success: result.started,
        error: result.started ? undefined : 'JEV 群聊正在运行中。',
        state: result.state
    };
}

async function continueJevGroupChat(groupId, topicId, sendStreamChunkToRenderer) {
    const groupConfig = await getAgentGroupConfig(groupId);
    if (!groupConfig || groupConfig.mode !== 'jev') {
        return { success: false, error: '当前群组未启用 JEV 群聊模式。' };
    }
    setGroupStreamCallback(groupId, topicId, sendStreamChunkToRenderer);
    const result = await ensureJevSessionOrchestrator().continue(groupId, topicId);

    // result may contain the internal runPromise. Electron IPC cannot clone Promise
    // instances, so expose only the renderer-facing, structured-clone-safe fields.
    return {
        success: result.success,
        error: result.error,
        reason: result.reason,
        state: result.state
    };
}

async function enqueueJevGroupAgent(groupId, topicId, agentId, sendStreamChunkToRenderer) {
    const groupConfig = await getAgentGroupConfig(groupId);
    if (!groupConfig || groupConfig.mode !== 'jev') {
        return { success: false, error: '当前群组未启用 JEV 群聊模式。' };
    }
    if (!groupConfig.members.includes(agentId)) {
        return { success: false, error: '该 Agent 不属于当前群组。' };
    }
    setGroupStreamCallback(groupId, topicId, sendStreamChunkToRenderer);
    const state = ensureJevSessionOrchestrator().enqueueAgent(groupId, topicId, agentId);
    return { success: true, state };
}

function getJevGroupChatState(groupId, topicId) {
    if (!jevSessionOrchestrator) {
        return {
            groupId,
            topicId,
            status: 'idle',
            running: false,
            currentAgentId: null,
            queue: [],
            manualQueue: [],
            autonomousRound: 0,
            historyRevision: 0,
            dirty: false,
            stopReason: null
        };
    }
    return jevSessionOrchestrator.getState(groupId, topicId);
}

/**
 * 优雅停止指定群组话题的后续发言队列。
 * 已经开始的 Agent 回复继续流式完成；尚未启动的成员与后续 JEV 裁决停止。
 * 当前回复如需立即终止，应使用 interruptGroupRequest(messageId)。
 */
async function interruptGroupChatQueue(groupId, topicId) {
    if (!groupId || !topicId) {
        return { success: false, error: '群组 ID 和话题 ID 不能为空。' };
    }

    const admissionCancellation = groupTopicAdmission?.cancelPending(
        getGroupHistoryDescriptor(groupId, topicId));
    const queueKey = getGroupQueueKey(groupId, topicId);
    groupQueueCancellationVersions.set(
        queueKey,
        (groupQueueCancellationVersions.get(queueKey) || 0) + 1
    );

    const activeMessageIds = [];
    for (const [messageId, request] of activeRequestControllers.entries()) {
        if (request.groupId !== groupId || request.topicId !== topicId) continue;
        activeMessageIds.push(messageId);
    }

    const jevResult = jevSessionOrchestrator
        ? await jevSessionOrchestrator.interrupt(groupId, topicId)
        : { success: true, wasRunning: false, currentReplyContinues: false };
    await admissionCancellation;
    const currentReplyContinues = activeMessageIds.length > 0
        || jevResult.currentReplyContinues === true;

    console.log(
        `[GroupChat] Gracefully stopped queue for ${groupId}/${topicId}; ` +
        `${activeMessageIds.length} active reply/replies continue to completion.`
    );

    return {
        success: true,
        groupId,
        topicId,
        interruptedRequests: 0,
        interruptedMessageIds: [],
        continuingRequests: activeMessageIds.length,
        continuingMessageIds: activeMessageIds,
        currentReplyContinues,
        jevSessionInterrupted: jevResult.wasRunning === true,
        message: currentReplyContinues
            ? '已停止后续群聊队列，当前回复将继续完成。'
            : '已停止后续群聊队列。'
    };
}


function hasActiveGroupWork() {
    if (activeRequestControllers.size > 0 || ordinaryGroupRuns.size > 0) return true;
    if (jevSessionOrchestrator?.sessions) {
        for (const session of jevSessionOrchestrator.sessions.values()) {
            if (session?.runPromise) return true;
        }
    }
    return false;
}

/** 应用退出时停下所有发言，见 modules/services/quitReplies.js。排队的消息留给准入处理，不取消。 */
function stopForQuit() {
    quitting = true;
    for (const session of jevSessionOrchestrator?.sessions.values() ?? []) {
        if (session.runPromise) void jevSessionOrchestrator.interrupt(session.groupId, session.topicId, { abortCurrent: true });
    }
    for (const { controller } of activeRequestControllers.values()) controller.abort();
}

async function saveRepliesForQuit() {
    stopForQuit();
    while (hasActiveGroupWork()) await new Promise(resolve => setTimeout(resolve, 20));
}

/** 停下并交出正在发言、还没写进历史的部分；再问给同一份。 */
function partialReplies() {
    if (stoppedReplies) return stoppedReplies;
    stoppedReplies = [...activeRequestControllers.values()].map(({ groupId, topicId, partial }) => {
        const message = partial?.();
        return message && { scope: getGroupHistoryDescriptor(groupId, topicId), message };
    }).filter(Boolean);
    stopForQuit();
    return stoppedReplies;
}

module.exports = {
    saveRepliesForQuit,
    partialReplies,
    noteToolApprovalMessage,
    DEFAULT_GROUP_CONTEXT_MESSAGE_WINDOW_SIZE,
    normalizeGroupContextWindowSettings,
    selectGroupContextHistory,
    initializePaths,
    initializeRuntimeServices,
    createAgentGroup,
    getAgentGroups,
    getAgentGroupConfig,
    saveAgentGroupConfig,
    deleteAgentGroup,
    handleGroupChatMessage,
    handleInviteAgentToSpeak, // 新增导出
    appendGroupHistoryMessage, // Game runtime publishes committed public events only.
    redoGroupChatMessage, // 新增导出
    interruptGroupRequest,
    interruptGroupChatQueue,
    startJevGroupChat,
    continueJevGroupChat,
    enqueueJevGroupAgent,
    getJevGroupChatState,
    hasActiveGroupWork,
    saveAgentGroupAvatar,
    getGroupTopics,
    createNewTopicForGroup,
    deleteGroupTopic,
    saveGroupTopicTitle,
    mutateGroupConfig,
    runGroupConfigOperation,
    regenerateGroupTopicTitle,
    getGroupChatHistory,
};
