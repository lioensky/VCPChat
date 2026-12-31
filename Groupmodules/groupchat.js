// Groupmodules/groupchat.js - 群组与群话题的配置、头像、标题与历史读取。
// 发言、邀请、重做、停止与 JEV 的一轮都在聊天核心里（rust_chat_data_service/src/core）；
// 成员的请求体与 JEV 裁决由 modules/services/chatCoreGroup.js 答复。

const fs = require('fs-extra');
const path = require('path');
const { validateSegment } = require('../modules/services/historyMutationQueue');
const { replaceFile } = require('../modules/utils/atomicReplace');

// Rust readers do not participate in the JS group queue. Publish only complete JSON.
function writeGroupConfig(configPath, config) {
    return replaceFile(configPath, JSON.stringify(config, null, 2) + '\n');
}
const {
    DEFAULT_JEV_MODE_SETTINGS,
    normalizeJevModeSettings
} = require('./modes/jevDecisionMode');
const {
    DEFAULT_GROUP_CONTEXT_MESSAGE_WINDOW_SIZE,
    normalizeGroupContextWindowSettings,
    selectGroupContextHistory
} = require('./groupContextWindow');

// 话题标题管理模块
const topicTitleManager = require('./topicTitleManager');

let mainAppPaths = {}; // 将由 main.js 初始化时传入
let groupHistoryMutationQueue = null;
let groupTopicUpdatedNotifier = null;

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
    notifyTopicUpdated = null
} = {}) {
    groupHistoryMutationQueue = historyMutationQueue;
    groupTopicUpdatedNotifier = typeof notifyTopicUpdated === 'function' ? notifyTopicUpdated : null;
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
async function createAgentGroup(groupName, initialConfig = {}, options = {}) {
    if (!mainAppPaths.AGENT_GROUPS_DIR) {
        return { success: false, error: 'GroupChat module paths not initialized.' };
    }
    try {
        const now = Date.now();
        const explicitGroupId = typeof options?.groupId === 'string' && options.groupId.trim()
            ? validateSegment(options.groupId.trim())
            : null;
        const rawSanitized = String(groupName || '').replace(/[^a-zA-Z0-9_-]/g, '_');
        const hasAlnum = /[a-zA-Z0-9]/.test(rawSanitized);
        const groupId = explicitGroupId || (hasAlnum
            ? `_Group_${rawSanitized.replace(/^_+|_+$/g, '')}_${now}`
            : `_Group_${now}`); // 统一可读前缀，避免纯中文名坍缩为连续下划线
        const groupDir = path.join(mainAppPaths.AGENT_GROUPS_DIR, groupId);

        if (await fs.pathExists(groupDir)) {
            return { success: false, code: 'GROUP_EXISTS', error: 'AgentGroup 文件夹已存在（ID冲突）。' };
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

        const rawInitial = initialConfig && typeof initialConfig === 'object' ? { ...initialConfig } : {};
        delete rawInitial.conversationOverrides;
        const configToSave = normalizeGroupModeSettings({
            ...defaultConfig,
            ...rawInitial,
            modeSettings: {
                ...defaultConfig.modeSettings,
                ...(rawInitial.modeSettings || {})
            },
            id: groupId,
            name: groupName
        });
        if (!Array.isArray(configToSave.topics) || configToSave.topics.length === 0) {
            configToSave.topics = defaultConfig.topics;
        }
        await writeGroupConfig(path.join(groupDir, 'config.json'), configToSave);

        for (const topic of configToSave.topics) {
            const topicId = topic?.id;
            if (!topicId) continue;
            const topicHistoryDir = path.join(mainAppPaths.USER_DATA_DIR, groupId, 'topics', topicId);
            await fs.ensureDir(topicHistoryDir);
            const historyFilePath = path.join(topicHistoryDir, 'history.json');
            if (!await fs.pathExists(historyFilePath)) {
                await fs.writeJson(historyFilePath, [], { spaces: 2 });
            }
        }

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

        await writeGroupConfig(configPath, newConfigData);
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
        console.log(`[GroupChat] AgentGroup ${groupId} 已删除。`);
        return { success: true };
    } catch (error) {
        console.error(`[GroupChat] 删除 AgentGroup ${groupId} 失败:`, error);
        return { success: false, error: error.message };
    }
}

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
        await writeGroupConfig(configPath, config);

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

function createNewTopicForGroup(groupId, topicName, options = {}) {
    return runGroupConfigOperation(groupId, () => createNewTopicForGroupUnlocked(groupId, topicName, options));
}
async function createNewTopicForGroupUnlocked(groupId, topicName, options = {}) {
    let groupConfig = await getAgentGroupConfig(groupId);
    if (!groupConfig) return { success: false, code: 'GROUP_NOT_FOUND', error: `Group ${groupId} not found.` };

    if (!Array.isArray(groupConfig.topics)) groupConfig.topics = [];

    let explicitTopicId = null;
    if (options && typeof options === 'object' && typeof options.topicId === 'string' && options.topicId.trim()) {
        try {
            explicitTopicId = validateSegment(options.topicId.trim());
        } catch {
            return { success: false, code: 'INVALID_TOPIC_ID', error: '无效的话题 ID。' };
        }
        if (explicitTopicId.startsWith('sidechat_')) {
            return { success: false, code: 'INVALID_TOPIC_ID', error: '不允许创建 sidechat_ 前缀的普通话题。' };
        }
        const existingTopic = groupConfig.topics.find(topic => topic && topic.id === explicitTopicId);
        if (existingTopic) {
            return {
                success: true,
                topicId: existingTopic.id,
                topicName: existingTopic.name,
                topics: groupConfig.topics,
                created: false,
            };
        }
        if (Array.isArray(groupConfig.archivedTopics) && groupConfig.archivedTopics.some(topic => topic && topic.id === explicitTopicId)) {
            return { success: false, code: 'TOPIC_ARCHIVED', error: '该话题已归档。' };
        }
    }

    const newTopicId = explicitTopicId || `group_topic_${Date.now()}`;
    const newTopic = { id: newTopicId, name: topicName || `新话题 ${groupConfig.topics.length + 1}`, createdAt: Date.now() };
    groupConfig.topics.unshift(newTopic);

    // 直接传递需要更新的部分给 saveAgentGroupConfig
    const result = await saveAgentGroupConfigUnlocked(groupId, { topics: groupConfig.topics });
    if (!result.success) return { success: false, error: result.error };

    const topicHistoryDir = path.join(mainAppPaths.USER_DATA_DIR, groupId, 'topics', newTopicId);
    await fs.ensureDir(topicHistoryDir);
    const historyFilePath = path.join(topicHistoryDir, 'history.json');
    if (!await fs.pathExists(historyFilePath)) {
        await fs.writeJson(historyFilePath, [], { spaces: 2 });
    }

    return { success: true, topicId: newTopicId, topicName: newTopic.name, topics: result.agentGroup.topics, created: true };
}

function deleteGroupTopic(groupId, topicIdToDelete, options = {}) {
    return runGroupConfigOperation(groupId, () => deleteGroupTopicUnlocked(groupId, topicIdToDelete, options));
}
async function deleteGroupTopicUnlocked(groupId, topicIdToDelete, options = {}) {
    let groupConfig = await getAgentGroupConfig(groupId);
    if (!groupConfig || !Array.isArray(groupConfig.topics)) {
        return { success: false, code: 'GROUP_NOT_FOUND', error: `Group ${groupId} or its topics not found.` };
    }

    const targetTopic = groupConfig.topics.find(topic => topic && topic.id === topicIdToDelete);
    if (!targetTopic) {
        return { success: false, code: 'TOPIC_NOT_FOUND', error: `Topic ID ${topicIdToDelete} not found in group ${groupId}.` };
    }
    if (targetTopic.marker?.deleteProtected === true) {
        return {
            success: false,
            code: 'TOPIC_DELETE_PROTECTED',
            error: `话题 "${targetTopic.name || topicIdToDelete}" 已开启防误删保护，请先解除保护后再删除。`,
        };
    }

    groupConfig.topics = groupConfig.topics.filter(topic => topic.id !== topicIdToDelete);

    let replacementTopicId = null;
    if (groupConfig.topics.length === 0) {
        const defaultTopic = { id: `group_topic_${Date.now()}`, name: "主要群聊", createdAt: Date.now() };
        replacementTopicId = defaultTopic.id;
        groupConfig.topics.push(defaultTopic);
        const defaultTopicHistoryDir = path.join(mainAppPaths.USER_DATA_DIR, groupId, 'topics', defaultTopic.id);
        await fs.ensureDir(defaultTopicHistoryDir);
        const historyPath = path.join(defaultTopicHistoryDir, 'history.json');
        if (!await fs.pathExists(historyPath)) {
            await fs.writeJson(historyPath, [], { spaces: 2 });
        }
    }

    const result = await saveAgentGroupConfigUnlocked(groupId, { topics: groupConfig.topics });
    if (!result.success) return { success: false, error: result.error };

    if (typeof options?.beforeRemoveDir === 'function') {
        await options.beforeRemoveDir(topicIdToDelete);
    }

    const topicDataDir = path.join(mainAppPaths.USER_DATA_DIR, groupId, 'topics', topicIdToDelete);
    const removeHistory = () => fs.remove(topicDataDir);
    if (groupHistoryMutationQueue) {
        const desc = getGroupHistoryDescriptor(groupId, topicIdToDelete);
        await groupHistoryMutationQueue.run(desc, removeHistory);
        groupHistoryMutationQueue.invalidateCache?.(desc);
    } else {
        await removeHistory();
    }

    return {
        success: true,
        remainingTopics: result.agentGroup.topics,
        ...(replacementTopicId ? { fallbackTopicId: replacementTopicId } : {}),
    };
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

module.exports = {
    DEFAULT_GROUP_CONTEXT_MESSAGE_WINDOW_SIZE,
    normalizeGroupContextWindowSettings,
    selectGroupContextHistory,
    initializePaths,
    initializeRuntimeServices,
    maybeSummarizeGroupTopic, // 聊天核心的群聊一轮结束后调用（chatCoreGroup）
    createAgentGroup,
    getAgentGroups,
    getAgentGroupConfig,
    saveAgentGroupConfig,
    deleteAgentGroup,
    appendGroupHistoryMessage, // Game runtime publishes committed public events only.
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
