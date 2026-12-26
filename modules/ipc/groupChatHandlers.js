const { vcpServerEndpoint } = require('../utils/vcpServerRoutes');
// modules/ipc/groupChatHandlers.js
const { ipcMain } = require('electron');
const path = require('path');
const fs = require('fs-extra');
const { pathToFileURL } = require('url');
const groupChat = require('../../Groupmodules/groupchat');
const { HistoryMutationQueue } = require('../services/historyMutationQueue');
const { clearTrajectoryOf, clearTrajectoriesOfOwner } = require('../modelTrajectory');

/**
 * Initializes group chat related IPC handlers.
 * @param {BrowserWindow} mainWindow The main window instance.
 * @param {object} context - An object containing necessary context.
 * @param {string} context.AGENT_DIR - The path to the agents directory.
 * @param {string} context.USER_DATA_DIR - The path to the user data directory.
 * @param {function} context.getSelectionListenerStatus - Function to get the current status of the selection listener.
 * @param {function} context.stopSelectionListener - Function to stop the selection listener.
 * @param {function} context.startSelectionListener - Function to start the selection listener.
 */
let ipcHandlersRegistered = false;
const AVATAR_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];

async function findAvatarUrl(agentDir, cacheBust = false) {
    for (const ext of AVATAR_EXTENSIONS) {
        const avatarPath = path.join(agentDir, `avatar${ext}`);
        if (await fs.pathExists(avatarPath)) {
            const url = pathToFileURL(avatarPath).toString();
            // Version by modification time: the URL changes when the avatar
            // does, so lists can reuse the cached image instead of
            // re-downloading every avatar on every refresh.
            const stat = await fs.stat(avatarPath).catch(() => null);
            const version = stat ? Math.round(stat.mtimeMs) : (cacheBust ? Date.now() : null);
            return version === null ? url : `${url}?v=${version}`;
        }
    }
    return null;
}

function initialize(mainWindow, context) {
    const {
        AGENT_DIR,
        USER_DATA_DIR,
        getSelectionListenerStatus,
        stopSelectionListener,
        startSelectionListener,
        fileWatcher,
        historyMutationQueue = new HistoryMutationQueue({ userDataDir: USER_DATA_DIR, fileWatcher }),
        gameService = null,
        chatCore = null
    } = context;

    if (ipcHandlersRegistered) {
        return;
    }

    // Helper function to get agent config, needed by multiple handlers
    const getAgentConfigById = async (agentId) => {
        const agentDir = path.join(AGENT_DIR, agentId);
        const configPath = path.join(agentDir, 'config.json');
        if (await fs.pathExists(configPath)) {
            const config = await fs.readJson(configPath);
            config.avatarUrl = await findAvatarUrl(agentDir, true);
            config.id = agentId; // Ensure ID is part of the returned config
            return config;
        }
        return { error: `Agent config for ${agentId} not found.` };
    };

    const notifyGroupTopicUpdated = payload => {
        if (mainWindow && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
            mainWindow.webContents.send('vcp-group-topic-updated', payload);
        }
    };

    groupChat.initializeRuntimeServices({
        historyMutationQueue,
        notifyTopicUpdated: notifyGroupTopicUpdated
    });

    // 话题即将被删除：聊天核心里它的回复、这一轮余下的发言、排队与待退回的消息一并作废。核心没启动时没有可丢的。
    const discardCoreTopic = async (groupId, topicId) => {
        const discarded = await chatCore?.discard({ ownerType: 'group', ownerId: groupId, topicId });
        if (discarded && !discarded.success && discarded.code !== 'CORE_UNAVAILABLE') {
            console.warn('[delete-group-topic] 聊天核心未能丢弃该话题的事务:', discarded.error);
        }
    };

    if (gameService) {
        let modelCache = { fetchedAt: 0, ids: [] };
        const readAllAgentConfigs = async () => {
            const entries = await fs.readdir(AGENT_DIR, { withFileTypes: true });
            const configs = await Promise.all(entries.filter(entry => entry.isDirectory())
                .map(entry => getAgentConfigById(entry.name)));
            return configs.filter(config => !config.error);
        };
        require('./gameHandlers').configureRuntime({
            gameService, groupChat, loadAgent: getAgentConfigById,
            listAgents: async () => {
                const configs = await readAllAgentConfigs();
                return configs.filter(config => config.model)
                    .map(config => ({
                        id: config.id,
                        name: config.name || config.id,
                        avatarUrl: config.avatarUrl,
                        model: typeof config.model === 'string' ? config.model.trim() : '',
                    }));
            },
            listModels: async ({ forceRefresh = false } = {}) => {
                const modelUsageTracker = require('../modelUsageTracker');
                const [favoriteModels, hotModels, agentConfigs] = await Promise.all([
                    modelUsageTracker.getFavoriteModels().catch(() => []),
                    modelUsageTracker.getHotModels(15).catch(() => []),
                    readAllAgentConfigs().catch(() => []),
                ]);
                const now = Date.now();
                if (forceRefresh || !modelCache.ids.length || now - modelCache.fetchedAt > 30000) {
                    try {
                        const settingsPath = path.join(path.dirname(USER_DATA_DIR), 'settings.json');
                        const settings = await fs.pathExists(settingsPath) ? await fs.readJson(settingsPath) : {};
                        if (settings?.vcpServerUrl) {
                            const modelsUrl = vcpServerEndpoint(settings.vcpServerUrl, 'models');
                            const headers = settings.vcpApiKey
                                ? { Authorization: `Bearer ${settings.vcpApiKey}` }
                                : {};
                            const response = await fetch(modelsUrl, {
                                headers,
                                signal: AbortSignal.timeout(4000),
                            });
                            if (response.ok) {
                                const payload = await response.json();
                                const remoteIds = (Array.isArray(payload?.data) ? payload.data : [])
                                    .map(item => (typeof item?.id === 'string' ? item.id.trim() : ''))
                                    .filter(Boolean);
                                if (remoteIds.length) {
                                    modelCache = { fetchedAt: now, ids: remoteIds };
                                }
                            }
                        }
                    } catch {
                        // Fall back to cached / local agent models without blocking table setup.
                    }
                }
                const clean = list => [...new Set((Array.isArray(list) ? list : [])
                    .map(id => (typeof id === 'string' ? id.trim() : ''))
                    .filter(Boolean))];
                const agentModels = agentConfigs
                    .map(cfg => (typeof cfg.model === 'string' ? cfg.model.trim() : ''))
                    .filter(Boolean);
                const models = clean([...favoriteModels, ...hotModels, ...agentModels, ...modelCache.ids]);
                return {
                    models,
                    favoriteModels: clean(favoriteModels),
                    hotModels: clean(hotModels),
                };
            },
        });
    }

    // --- Group Chat IPC Handlers ---
    ipcMain.handle('create-agent-group', async (event, groupName, initialConfig) => {
        return await groupChat.createAgentGroup(groupName, initialConfig);
    });

    ipcMain.handle('get-agent-groups', async () => {
        return await groupChat.getAgentGroups();
    });

    ipcMain.handle('get-agent-group-config', async (event, groupId) => {
        return await groupChat.getAgentGroupConfig(groupId);
    });

    ipcMain.handle('save-agent-group-config', async (event, groupId, configData) => {
        return await groupChat.saveAgentGroupConfig(groupId, configData);
    });

    ipcMain.handle('delete-agent-group', async (event, groupId) => {
        const doomed = await groupChat.getAgentGroupConfig(groupId).catch(() => null);
        for (const topic of doomed?.topics || []) await discardCoreTopic(groupId, topic.id);
        const result = await groupChat.deleteAgentGroup(groupId);
        if (result?.success) await clearTrajectoriesOfOwner({ groupId });
        return result;
    });

    ipcMain.handle('save-agent-group-avatar', async (event, groupId, avatarData) => {
        const listenerWasActive = getSelectionListenerStatus();
        if (listenerWasActive) {
            stopSelectionListener();
            console.log('[Main] Temporarily stopped selection listener for group avatar dialog.');
        }
        try {
            const result = await groupChat.saveAgentGroupAvatar(groupId, avatarData);
            return result;
        } finally {
            if (listenerWasActive) {
                startSelectionListener();
                console.log('[Main] Restarted selection listener after group avatar dialog.');
            }
        }
    });

    ipcMain.handle('get-group-topics', async (event, groupId, searchTerm) => {
        return await groupChat.getGroupTopics(groupId, searchTerm);
    });

    ipcMain.handle('create-new-topic-for-group', async (event, groupId, topicName) => {
        return await groupChat.createNewTopicForGroup(groupId, topicName);
    });

    ipcMain.handle('delete-group-topic', async (event, groupId, topicId) => {
        await discardCoreTopic(groupId, topicId);
        const result = await groupChat.deleteGroupTopic(groupId, topicId);
        if (result?.success) await clearTrajectoryOf({ groupId, topicId });
        return result;
    });

    ipcMain.handle('save-group-topic-title', async (event, groupId, topicId, newTitle) => {
        return await groupChat.saveGroupTopicTitle(groupId, topicId, newTitle);
    });

    ipcMain.handle('regenerate-group-topic-title', async (event, groupId, topicId) => {
        return await groupChat.regenerateGroupTopicTitle(groupId, topicId);
    });

    ipcMain.handle('get-group-chat-history', async (event, groupId, topicId) => {
        return await groupChat.getGroupChatHistory(groupId, topicId);
    });

    ipcMain.handle('save-group-chat-history', async (event, groupId, topicId, history, options) => {
        if (!groupId || !topicId || !Array.isArray(history)) {
            const errorMsg = `保存群组 ${groupId} 话题 ${topicId} 聊天历史失败: 参数无效。`;
            console.error(errorMsg);
            return { success: false, error: errorMsg };
        }
        // 群话题的历史同样由聊天核心写，成员的回复随时可能存进去：整份目标必须带着调用方读到的那一份
        // （expectedHistory），规则同 save-chat-history。不带基线的一律拒绝，不拿窗口可能过期的整份历史去盖。
        if (!Array.isArray(options?.expectedHistory)) {
            return {
                success: false, code: 'HISTORY_BASELINE_REQUIRED',
                error: '保存整份聊天历史需要带上读到的基线（expectedHistory）；逐条改动请在最新历史上按消息标识进行。',
            };
        }
        try {
            await historyMutationQueue.replace(
                { itemId: groupId, itemType: 'group', topicId },
                history,
                { requireExisting: true, expectedHistory: options?.expectedHistory }
            );
            console.log(`[Main IPC] 群组 ${groupId} 话题 ${topicId} 聊天历史已通过共享历史队列保存`);
            return { success: true };
        } catch (error) {
            console.error(`[Main IPC] 保存群组 ${groupId} 话题 ${topicId} 聊天历史失败:`, error);
            return { success: false, error: error.message, code: error.code };
        }
    });

    ipcHandlersRegistered = true;
}

module.exports = {
    initialize
};
