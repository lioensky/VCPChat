const { vcpServerEndpoint } = require('../utils/vcpServerRoutes');
// modules/ipc/chatHandlers.js
const { ipcMain, dialog, BrowserWindow } = require('electron');
const fs = require('fs-extra');
const path = require('path');
const {
    resolveRememberedAttachmentDirectory,
    rememberAttachmentDirectory
} = require('../services/attachmentDialogState');
const topicTitleManager = require('../../Groupmodules/topicTitleManager');
const groupChat = require('../../Groupmodules/groupchat');
const { clearTrajectoryOf } = require('../modelTrajectory');
const { HistoryMutationQueue, conversationKey, validateSegment } = require('../services/historyMutationQueue');
const workspaceHandlers = require('./workspaceHandlers');
const { removeSideChatChildrenOfParent } = require('./sideChatHandlers');
const { describeChatRequestError, readChatHttpError, chatResponseError } = require('../chatRequestError');
const { createTopicMarkerStore, normalizeTopicMarker } = require('../services/topicMarkerStore');
const { calculateTopicUnreadCount, isAuthoritativeUnreadSource } = require('../shared/topicUnread');
const { createAgentTopicTitleSaver } = require('../services/agentTopicTitle');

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
let chatActionsInstance = null;
const INTERRUPT_TIMEOUT_MS = 5000;

function initialize(mainWindow, context) {
    const {
        AGENT_DIR,
        USER_DATA_DIR,
        APP_DATA_ROOT_IN_PROJECT,
        NOTES_AGENT_ID,
        agentConfigManager,
        settingsManager,
        composerDraftStore = null,
        historyMutationQueue = new HistoryMutationQueue({ userDataDir: USER_DATA_DIR })
    } = context;

    const chatCore = context.chatCore;


    if (ipcHandlersRegistered) {
        return chatActionsInstance;
    }

    ipcMain.handle('composer-drafts:take', async () => {
        if (!composerDraftStore) return { success: true, drafts: {} };
        return composerDraftStore.takePersisted();
    });

    ipcMain.on('composer-drafts:patch', (_event, patch) => {
        composerDraftStore?.applyPatch(patch);
    });

    // 改动落盘之后才答复：聊天核心退回的提问要等这一步才签收。
    ipcMain.handle('composer-drafts:save', async (_event, patch) => {
        if (!composerDraftStore) return { success: false, error: '草稿存储不可用' };
        try {
            return await composerDraftStore.save(patch);
        } catch (error) {
            console.error('[ComposerDrafts] 草稿写入失败:', error);
            return { success: false, error: error?.message || String(error) };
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

    const saveAgentTopicTitle = createAgentTopicTitleSaver({ agentConfigManager });
    ipcMain.handle('save-agent-topic-title', (event, agentId, topicId, newTitle, options = {}) => (
        saveAgentTopicTitle(agentId, topicId, newTitle, options)
    ));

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

    const bookmarks = require('../services/turnBookmarks').createTurnBookmarks(historyMutationQueue);
    ipcMain.handle('get-turn-marks', (_event, scope) => bookmarks.read(scope));
    ipcMain.handle('set-turn-mark', (_event, scope, messageId, color) => bookmarks.set(scope, messageId, color));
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
        // 单聊话题（辅助对话的子话题也是）的历史由聊天核心写，回复随时可能存进去。
        // 整份目标必须带着调用方读到的那一份（expectedHistory）：没有它，这里只能拿窗口可能过期的整份历史
        // 去和磁盘比，核心在窗口上次同步之后存下的回复会被当成“要删掉的”。所以不带基线的一律拒绝。
        if (!Array.isArray(options?.expectedHistory)) {
            return {
                success: false, code: 'HISTORY_BASELINE_REQUIRED',
                error: '保存整份聊天历史需要带上读到的基线（expectedHistory）；逐条改动请在最新历史上按消息标识进行。',
            };
        }
        try {
            // 队列把这份目标化成核心的 history 命令：先核对基线，再带上此刻读到的版本；
            // 基线对不上或核心报冲突时返回 HISTORY_CONFLICT。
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

    async function createAgentTopic(agentId, topicName, options = false) {
        try {
            const opts = (options && typeof options === 'object') ? options : { isBranch: Boolean(options) };
            let explicitTopicId = null;
            if (typeof opts.topicId === 'string' && opts.topicId.trim()) {
                try {
                    explicitTopicId = validateSegment(opts.topicId.trim());
                } catch {
                    return { success: false, code: 'INVALID_TOPIC_ID', error: '无效的话题 ID。' };
                }
                if (explicitTopicId.startsWith('sidechat_')) {
                    return { success: false, code: 'INVALID_TOPIC_ID', error: '不允许创建 sidechat_ 前缀的普通话题。' };
                }
            }
            const timestamp = Date.now();
            const creatorSource = typeof opts.creatorSource === 'string' && opts.creatorSource.trim()
                ? opts.creatorSource.trim()
                : 'ui';

            if (!agentConfigManager) {
                console.error(`AgentConfigManager not available, cannot safely create topic for agent ${agentId}`);
                return { error: 'AgentConfigManager 未初始化，无法安全创建话题。' };
            }

            if (explicitTopicId) {
                return await agentConfigManager.runAgentOperation(agentId, async () => {
                    const { configPath } = agentConfigManager.getAgentPaths(agentId);
                    if (!await fs.pathExists(configPath)) {
                        throw new Error('AGENT_DELETED');
                    }
                    const existingConfig = await agentConfigManager.readAgentConfig(agentId);
                    if (existingConfig.topics && !Array.isArray(existingConfig.topics)) {
                        return { error: `配置文件已损坏: 'topics' 字段不是一个数组。` };
                    }
                    const existingTopics = existingConfig.topics || [];
                    const existing = existingTopics.find(t => t && t.id === explicitTopicId);
                    if (existing) {
                        return {
                            success: true,
                            topicId: existing.id,
                            topicName: existing.name,
                            topics: existingTopics,
                            created: false,
                        };
                    }
                    if (Array.isArray(existingConfig.archivedTopics)
                        && existingConfig.archivedTopics.some(t => t && t.id === explicitTopicId)) {
                        return { success: false, code: 'TOPIC_ARCHIVED', error: '该话题已归档。' };
                    }
                    const newTopic = {
                        id: explicitTopicId,
                        name: topicName || `新话题 ${existingTopics.length + 1}`,
                        createdAt: timestamp,
                        unread: false,
                        creatorSource,
                    };
                    const updatedConfig = {
                        ...existingConfig,
                        topics: [newTopic, ...existingTopics],
                    };
                    await agentConfigManager.writeAgentConfig(agentId, updatedConfig, { requireExisting: true });
                    const topicHistoryDir = path.join(USER_DATA_DIR, agentId, 'topics', explicitTopicId);
                    await fs.ensureDir(topicHistoryDir);
                    const historyPath = path.join(topicHistoryDir, 'history.json');
                    if (!await fs.pathExists(historyPath)) {
                        await fs.writeJson(historyPath, [], { spaces: 2 });
                    }
                    return {
                        success: true,
                        topicId: explicitTopicId,
                        topicName: newTopic.name,
                        topics: updatedConfig.topics,
                        created: true,
                    };
                });
            }

            const newTopicId = `topic_${timestamp}`;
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
                creatorSource,
            };

            const update = await agentConfigManager.updateAgentConfig(agentId, existingConfig => ({
                ...existingConfig,
                topics: [newTopic, ...(existingConfig.topics || [])]
            }), { afterWrite: async () => {
                const topicHistoryDir = path.join(USER_DATA_DIR, agentId, 'topics', newTopicId);
                await fs.ensureDir(topicHistoryDir);
                const historyPath = path.join(topicHistoryDir, 'history.json');
                if (!await fs.pathExists(historyPath)) {
                    await fs.writeJson(historyPath, [], { spaces: 2 });
                }
            } });
            const updatedConfig = update.config;

            return { success: true, topicId: newTopicId, topicName: newTopic.name, topics: updatedConfig.topics, created: true };
        } catch (error) {
            console.error(`为Agent ${agentId} 创建新话题失败:`, error);
            return { error: error.message };
        }
    }

    ipcMain.handle('create-new-topic-for-agent', async (event, agentId, topicName, isBranch = false) => (
        createAgentTopic(agentId, topicName, isBranch)
    ));

    async function deleteAgentTopic(agentId, topicIdToDelete) {
        try {
            if (agentConfigManager) {
                // 先读取当前配置进行验证
                const currentConfig = await agentConfigManager.readAgentConfig(agentId);
                if (!currentConfig.topics || !Array.isArray(currentConfig.topics)) {
                    return { error: `配置文件损坏或缺少话题列表。` };
                }
                const targetTopic = currentConfig.topics.find(t => t.id === topicIdToDelete);
                if (!targetTopic) {
                    return { code: 'TOPIC_NOT_FOUND', error: `未找到要删除的话题 ID: ${topicIdToDelete}` };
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
                    // 聊天核心里这个话题的回复、排队与待退回的消息随话题一起作废；核心没启动时没有可丢的。
                    const discarded = await chatCore?.discard({ ownerType: 'agent', ownerId: agentId, topicId: topicIdToDelete });
                    if (discarded && !discarded.success && discarded.code !== 'CORE_UNAVAILABLE') {
                        console.warn('[delete-topic] 聊天核心未能丢弃该话题的事务:', discarded.error);
                    }
                    await historyMutationQueue.run(
                        { itemId: agentId, itemType: 'agent', topicId: topicIdToDelete },
                        () => fs.remove(topicDataDir)
                    );
                    historyMutationQueue.invalidateCache({ itemId: agentId, itemType: 'agent', topicId: topicIdToDelete });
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
                await removeSideChatChildrenOfParent({
                    USER_DATA_DIR,
                    agentId,
                    parentTopicId: topicIdToDelete,
                    historyMutationQueue
                })
                    .catch(err => console.warn('[delete-topic] Failed to remove side chats:', err));

                return {
                    success: true,
                    remainingTopics,
                    ...(replacementCreated ? { fallbackTopicId: replacementTopicId } : {}),
                };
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
    }

    ipcMain.handle('delete-topic', async (event, agentId, topicIdToDelete) => (
        deleteAgentTopic(agentId, topicIdToDelete)
    ));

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

    // 中止一条窗口自己直接发给 VCP 的请求（上下文压缩）。聊天回复的停止由聊天核心负责。
    ipcMain.handle('interrupt-vcp-request', async (_event, { messageId } = {}) => {
        try {
            const settingsPath = path.join(APP_DATA_ROOT_IN_PROJECT, 'settings.json');
            if (!await fs.pathExists(settingsPath)) return { success: false, error: 'Settings file not found.' };
            const settings = await fs.readJson(settingsPath);
            const { vcpServerUrl: vcpUrl, vcpApiKey } = settings;

            if (!vcpUrl) {
                return { success: false, error: 'VCP Server URL is not configured.' };
            }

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
                // 服务卡住时中止请求本身也会挂住；超时就由调用方自己本地收尾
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
            return { success: true, message: result.message };

        } catch (error) {
            console.error(`[Main - interrupt] Error sending interrupt request for messageId ${messageId}:`, error);
            return { success: false, ...describeChatRequestError(error, undefined, '中止请求失败') };
        }
    });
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
    async function setAgentTopicUnread(agentId, topicId, unread, source = 'manual') {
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
                    throw Object.assign(new Error(`未找到话题 ${topicId}`), { code: 'TOPIC_NOT_FOUND' });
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
            return {
                success: false,
                ...(error?.code ? { code: error.code } : {}),
                error: error.message
            };
        }
    }

    ipcMain.handle('set-topic-unread', async (event, agentId, topicId, unread, source = 'manual') => (
        setAgentTopicUnread(agentId, topicId, unread, source)
    ));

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

    async function setAgentTopicDeleteProtected(agentId, topicId, deleteProtected) {
        try {
            if (!agentId || !topicId || typeof deleteProtected !== 'boolean') {
                return { success: false, error: '缺少有效的 agentId、topicId 或 deleteProtected 参数。' };
            }
            if (!agentConfigManager) {
                return { success: false, error: 'AgentConfigManager 未初始化，无法安全更新防删保护。' };
            }

            let savedMarker = null;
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
                    const nextMarker = normalizeTopicMarker({
                        ...(topic.marker || {}),
                        deleteProtected,
                        updatedAt: Date.now(),
                    });
                    if (nextMarker) {
                        updatedTopic.marker = nextMarker;
                    } else {
                        delete updatedTopic.marker;
                    }
                    savedMarker = nextMarker;
                    return updatedTopic;
                });
                if (!found) {
                    throw Object.assign(new Error(`未找到话题 ${topicId}`), { code: 'TOPIC_NOT_FOUND' });
                }
                savedTopics = topics;
                return { ...existingConfig, topics };
            });

            return {
                success: true,
                marker: savedMarker,
                topics: savedTopics,
            };
        } catch (error) {
            console.error('[setAgentTopicDeleteProtected] Error:', error);
            return {
                success: false,
                ...(error?.code ? { code: error.code } : {}),
                error: error.message,
            };
        }
    }

    async function patchAgentTopic(agentId, topicId, patch = {}) {
        const isSafeSegment = value => typeof value === 'string'
            && value.trim().length > 0
            && value !== '.'
            && value !== '..'
            && !/[\\/\0]/.test(value);
        if (!isSafeSegment(agentId) || !isSafeSegment(topicId)) {
            return { success: false, code: 'INVALID_PARAMS', error: '无效的 agentId 或 topicId。' };
        }
        if (!agentConfigManager) {
            return { success: false, error: 'AgentConfigManager 未初始化，无法安全更新话题。' };
        }

        let trimmedTitle = null;
        if (patch.title !== undefined) {
            const cleaned = typeof patch.title === 'string'
                ? Array.from(
                    patch.title
                        .replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]+/g, ' ')
                        .replace(/\s+/g, ' ')
                        .trim()
                ).slice(0, 200).join('')
                : '';
            if (!cleaned) {
                return { success: false, code: 'INVALID_TITLE', error: '话题标题不能为空。' };
            }
            trimmedTitle = cleaned;
        }
        if (patch.unread !== undefined && typeof patch.unread !== 'boolean') {
            return { success: false, code: 'INVALID_PARAMS', error: 'unread 必须为布尔值。' };
        }
        if (patch.deleteProtected !== undefined && typeof patch.deleteProtected !== 'boolean') {
            return { success: false, code: 'INVALID_PARAMS', error: 'deleteProtected 必须为布尔值。' };
        }

        const hasMutation = trimmedTitle !== null
            || typeof patch.unread === 'boolean'
            || typeof patch.deleteProtected === 'boolean';

        try {
            return await agentConfigManager.runAgentOperation(agentId, async () => {
                const { configPath } = agentConfigManager.getAgentPaths(agentId);
                if (!await fs.pathExists(configPath)) {
                    throw new Error('AGENT_DELETED');
                }
                const existingConfig = await agentConfigManager.readAgentConfig(agentId);
                if (!Array.isArray(existingConfig.topics)) {
                    throw new Error('配置文件损坏或缺少话题列表');
                }
                const index = existingConfig.topics.findIndex(t => t && t.id === topicId);
                if (index === -1) {
                    return { success: false, code: 'TOPIC_NOT_FOUND', error: `未找到话题 ${topicId}` };
                }
                if (!hasMutation) {
                    return { success: true, topic: existingConfig.topics[index], topics: existingConfig.topics };
                }
                const nextTopic = { ...existingConfig.topics[index] };
                if (trimmedTitle !== null) {
                    nextTopic.name = trimmedTitle;
                }
                if (typeof patch.unread === 'boolean') {
                    nextTopic.unread = patch.unread;
                    if (patch.unread) {
                        nextTopic.unreadSource = 'manual';
                    } else {
                        delete nextTopic.unreadSource;
                    }
                }
                if (typeof patch.deleteProtected === 'boolean') {
                    const nextMarker = normalizeTopicMarker({
                        ...(nextTopic.marker || {}),
                        deleteProtected: patch.deleteProtected,
                        updatedAt: Date.now(),
                    });
                    if (nextMarker) {
                        nextTopic.marker = nextMarker;
                    } else {
                        delete nextTopic.marker;
                    }
                }
                const nextTopics = existingConfig.topics.map((t, i) => (i === index ? nextTopic : t));
                await agentConfigManager.writeAgentConfig(
                    agentId,
                    { ...existingConfig, topics: nextTopics },
                    { requireExisting: true }
                );
                return { success: true, topic: nextTopic, topics: nextTopics };
            });
        } catch (error) {
            const errorMessage = error?.code === 'ENOENT' ? 'AGENT_DELETED' : error.message;
            console.error('[patchAgentTopic] Error:', error);
            return {
                success: false,
                ...(error?.code ? { code: error.code } : {}),
                error: errorMessage,
            };
        }
    }

    const branchQueues = new Map();
    function runBranchSerialized(key, operation) {
        const previous = branchQueues.get(key) || Promise.resolve();
        const current = previous.catch(() => {}).then(operation);
        branchQueues.set(key, current);
        const cleanup = () => {
            if (branchQueues.get(key) === current) branchQueues.delete(key);
        };
        current.then(cleanup, cleanup);
        return current;
    }

    async function branchTopic({ ownerType, ownerId, sourceTopicId, upToMsgId, newTopicId, title } = {}) {
        if (ownerType !== 'agent' && ownerType !== 'group') {
            return { success: false, status: 400, code: 'invalid_owner_type', error: '无效的 ownerType。' };
        }
        try {
            validateSegment(ownerId);
            validateSegment(sourceTopicId);
            validateSegment(newTopicId);
        } catch {
            return { success: false, status: 400, code: 'invalid_params', error: '无效的实体或话题 ID。' };
        }
        if (sourceTopicId.startsWith('sidechat_') || newTopicId.startsWith('sidechat_')) {
            return { success: false, status: 400, code: 'invalid_topic_id', error: '不支持对 sidechat_ 子话题执行分支。' };
        }
        if (typeof upToMsgId !== 'string' || !upToMsgId.trim()) {
            return { success: false, status: 400, code: 'invalid_params', error: '缺少有效的 upToMsgId。' };
        }

        const norm = v => (process.platform === 'win32' ? v.toLowerCase() : v);
        const lockKey = `${ownerType}:${norm(ownerId)}:${norm(newTopicId)}`;
        return runBranchSerialized(lockKey, () => branchTopicUnlocked({
            ownerType, ownerId, sourceTopicId, upToMsgId, newTopicId, title,
        }));
    }

    async function branchTopicUnlocked({ ownerType, ownerId, sourceTopicId, upToMsgId, newTopicId, title }) {

        let ownerConfig;
        if (ownerType === 'agent') {
            const configPath = path.join(AGENT_DIR, ownerId, 'config.json');
            if (!await fs.pathExists(configPath)) {
                return { success: false, status: 404, code: 'owner_not_found', error: `Agent ${ownerId} 不存在。` };
            }
            ownerConfig = agentConfigManager
                ? await agentConfigManager.readAgentConfig(ownerId)
                : await fs.readJson(configPath);
        } else {
            ownerConfig = await groupChat.getAgentGroupConfig(ownerId);
            if (!ownerConfig) {
                return { success: false, status: 404, code: 'owner_not_found', error: `群组 ${ownerId} 不存在。` };
            }
            if (ownerConfig.mode === 'game') {
                return { success: false, status: 409, code: 'game_group_forbidden', error: '游戏群不支持分支操作。' };
            }
        }

        const topics = Array.isArray(ownerConfig?.topics) ? ownerConfig.topics : [];
        const archivedTopics = Array.isArray(ownerConfig?.archivedTopics) ? ownerConfig.archivedTopics : [];

        // 幂等：若 newTopicId 已存在，直接返回当前消息数
        if (topics.some(t => t && t.id === newTopicId)) {
            const existingHistory = await historyMutationQueue.read({
                itemId: ownerId,
                itemType: ownerType,
                topicId: newTopicId,
            }).catch(() => []);
            return {
                success: true,
                topicId: newTopicId,
                msgCount: Array.isArray(existingHistory) ? existingHistory.length : 0,
                created: false,
                topics,
            };
        }
        if (archivedTopics.some(t => t && t.id === newTopicId)) {
            return { success: false, status: 409, code: 'topic_archived', error: `目标话题 ${newTopicId} 已归档。` };
        }

        const sourceTopic = topics.find(t => t && t.id === sourceTopicId);
        if (!sourceTopic) {
            return { success: false, status: 404, code: 'topic_not_found', error: `未找到源话题 ${sourceTopicId}。` };
        }

        const sourceHistory = await historyMutationQueue.read({
            itemId: ownerId,
            itemType: ownerType,
            topicId: sourceTopicId,
        });
        const msgIndex = Array.isArray(sourceHistory)
            ? sourceHistory.findIndex(msg => msg && msg.id === upToMsgId)
            : -1;
        if (msgIndex === -1) {
            return { success: false, status: 404, code: 'message_not_found', error: `源话题中未找到消息 ${upToMsgId}。` };
        }

        const slicedHistory = sourceHistory.slice(0, msgIndex + 1);
        const branchTitle = (typeof title === 'string' && title.trim())
            ? title.trim()
            : `${sourceTopic.name || '未命名话题'} (分支)`;

        const createResult = ownerType === 'agent'
            ? await createAgentTopic(ownerId, branchTitle, { isBranch: true, topicId: newTopicId, creatorSource: 'mobile' })
            : await groupChat.createNewTopicForGroup(ownerId, branchTitle, { topicId: newTopicId });

        if (!createResult?.success) {
            if (createResult?.code === 'TOPIC_ARCHIVED') {
                return { success: false, status: 409, code: 'topic_archived', error: createResult.error };
            }
            return { success: false, status: 500, code: 'create_branch_topic_failed', error: createResult?.error || '创建分支话题失败。' };
        }

        // 并发竞态下若已被其他请求创建，直接返回现有消息数
        if (createResult.created === false) {
            const existingHistory = await historyMutationQueue.read({
                itemId: ownerId,
                itemType: ownerType,
                topicId: newTopicId,
            }).catch(() => []);
            return {
                success: true,
                topicId: newTopicId,
                msgCount: Array.isArray(existingHistory) ? existingHistory.length : 0,
                created: false,
                title: createResult.topicName || branchTitle,
                topics: createResult.topics,
            };
        }

        try {
            await historyMutationQueue.replace(
                { itemId: ownerId, itemType: ownerType, topicId: newTopicId },
                slicedHistory,
                { requireExisting: true, expectedHistory: [] }
            );
        } catch (writeError) {
            // 写盘失败时回滚删掉新建的空分支话题
            try {
                if (ownerType === 'agent') {
                    await deleteAgentTopic(ownerId, newTopicId);
                } else {
                    await groupChat.deleteGroupTopic(ownerId, newTopicId);
                }
            } catch (rollbackErr) {
                console.warn('[branchTopic] Failed to rollback empty branch topic:', rollbackErr);
            }
            const status = writeError?.code === 'HISTORY_CONFLICT' ? 409 : 500;
            const code = writeError?.code === 'HISTORY_CONFLICT' ? 'history_conflict' : 'branch_history_write_failed';
            return { success: false, status, code, error: writeError?.message || '写入分支历史失败。' };
        }

        return {
            success: true,
            topicId: newTopicId,
            msgCount: slicedHistory.length,
            created: true,
            title: branchTitle,
            topics: createResult.topics,
        };
    }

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

    ipcMain.handle('agent-topic:update-guests', (_event, hostAgentId, topicId, allowedGuests) => (
        updateAgentTopicGuests(agentConfigManager, hostAgentId, topicId, allowedGuests, { merge: true })
    ));

    ipcHandlersRegistered = true;
    chatActionsInstance = {
        saveAgentTopicTitle,
        createAgentTopic,
        deleteAgentTopic,
        setAgentTopicUnread,
        setAgentTopicDeleteProtected,
        patchAgentTopic,
        branchTopic,
    };
    return chatActionsInstance;
}

async function updateAgentTopicGuests(agentConfigManager, hostAgentId, topicId, allowedGuests, { merge = false } = {}) {
    const isPathSegment = value => typeof value === 'string' && value.length > 0 && value.trim() === value
        && !/[<>:"/\\|?*\x00-\x1f\x7f]|\.$/u.test(value)
        && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(value);
    if (!isPathSegment(hostAgentId) || !isPathSegment(topicId)
        || !Array.isArray(allowedGuests) || !allowedGuests.every(isPathSegment)) {
        return { success: false, error: '话题主、话题或访客 ID 无效。' };
    }
    if (!agentConfigManager) return { success: false, error: '话题配置服务未初始化。' };
    try {
        const hostKey = agentConfigManager.normalizeId(hostAgentId);
        const normalizeGuests = list => {
            const seen = new Set([hostKey]);
            return list.filter(id => {
                if (!isPathSegment(id)) return false;
                const key = agentConfigManager.normalizeId(id);
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
            });
        };
        let savedGuests = [];
        await agentConfigManager.updateAgentConfig(hostAgentId, config => {
            const index = Array.isArray(config.topics) ? config.topics.findIndex(topic => topic?.id === topicId) : -1;
            if (index < 0) throw new Error('未找到话题。');
            const existing = merge && Array.isArray(config.topics[index].allowedGuests) ? config.topics[index].allowedGuests : [];
            savedGuests = normalizeGuests(merge ? [...existing, ...allowedGuests] : allowedGuests);
            const topics = config.topics.slice();
            topics[index] = { ...topics[index], allowedGuests: savedGuests };
            return { ...config, topics };
        });
        return { success: true, allowedGuests: savedGuests };
    } catch (error) {
        return { success: false, error: error.message };
    }
}

module.exports = {
    initialize,
    getChatActions: () => chatActionsInstance,
    updateAgentTopicGuests,
};
