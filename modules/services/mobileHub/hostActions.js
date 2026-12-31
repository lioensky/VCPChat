'use strict';

const crypto = require('crypto');
const path = require('path');
const fs = require('fs-extra');
const { validateSegment } = require('../historyMutationQueue');

const MAX_AVATAR_BYTES = 20 * 1024 * 1024;
const AVATAR_MIME_TO_EXT = Object.freeze({
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
});

const OWNER_PATCH_FORBIDDEN_KEYS = new Set([
    'id',
    'topics',
    'archivedTopics',
    'conversationOverrides',
    'avatarUrl',
    'agentDataPath',
    'avatar',
    'stripRegexes',
]);

const OWNER_CREATE_FORBIDDEN_KEYS = new Set([
    'id',
    'archivedTopics',
    'conversationOverrides',
    'avatarUrl',
    'agentDataPath',
    'avatar',
    'stripRegexes',
]);

function hostError(status, code, message) {
    return Object.assign(new Error(message), { status, code });
}

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertOwnerType(ownerType) {
    if (ownerType !== 'agent' && ownerType !== 'group') {
        throw hostError(400, 'invalid_owner_type', `无效的 ownerType: ${ownerType}`);
    }
}

function assertSafeId(value, label = 'id') {
    if (typeof value !== 'string' || !value.trim()) {
        throw hostError(400, 'invalid_params', `缺少有效的 ${label}`);
    }
    const trimmed = value.trim();
    try {
        return validateSegment(trimmed);
    } catch {
        throw hostError(400, 'invalid_params', `无效的 ${label}: ${trimmed}`);
    }
}

function assertNormalTopicId(topicId) {
    const safe = assertSafeId(topicId, 'topicId');
    if (safe.startsWith('sidechat_')) {
        throw hostError(400, 'invalid_topic_id', '不支持对 sidechat_ 子话题执行移动端操作');
    }
    return safe;
}

function sanitizeConfigObject(raw, forbiddenKeys) {
    if (!isPlainObject(raw)) return {};
    const out = {};
    for (const [key, value] of Object.entries(raw)) {
        if (value === undefined || forbiddenKeys.has(key)) continue;
        out[key] = value;
    }
    return out;
}

function sanitizeCreateTopics(rawTopics, defaultTitle) {
    if (rawTopics === undefined) return undefined;
    if (!Array.isArray(rawTopics)) {
        throw hostError(400, 'invalid_params', 'config.topics 必须是数组');
    }
    const seen = new Set();
    const cleaned = [];
    for (const entry of rawTopics) {
        if (!isPlainObject(entry)) {
            throw hostError(400, 'invalid_params', 'config.topics 项必须是 JSON 对象');
        }
        const safeId = assertNormalTopicId(entry.id);
        const dedupeKey = process.platform === 'win32' ? safeId.toLowerCase() : safeId;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        cleaned.push({
            id: safeId,
            name: (typeof entry.name === 'string' && entry.name.trim()) ? entry.name.trim() : defaultTitle,
            createdAt: Number.isSafeInteger(entry.createdAt) ? entry.createdAt : Date.now(),
            ...(typeof entry.unread === 'boolean' ? { unread: entry.unread } : {}),
        });
    }
    return cleaned;
}

function extensionForAvatarMime(mimeType) {
    if (typeof mimeType !== 'string') return null;
    const normalized = mimeType.split(';')[0].trim().toLowerCase();
    return AVATAR_MIME_TO_EXT[normalized] || null;
}

/**
 * 构建 MobileHub 主进程 host_call 处理器。
 * 所有业务逻辑直接复用现有主进程句柄，不重复实现写盘/缓存/归档逻辑。
 */
function createHostActionHandler({
    agentDir,
    groupDir,
    userDataDir,
    settingsManager,
    agentConfigManager,
    groupChat,
    archiveHost,
    waitForTopicArchive = () => Promise.resolve(),
    getMainWindow = () => null,
    notifyTopicLibraryChanged = null,
    agentActions,
    chatActions,
    groupActions,
    logger = console,
} = {}) {
    function sha256Equal(left, right) {
        const a = crypto.createHash('sha256').update(String(left), 'utf8').digest();
        const b = crypto.createHash('sha256').update(String(right), 'utf8').digest();
        return crypto.timingSafeEqual(a, b);
    }

    async function handleAuthLogin(params) {
        const username = typeof params?.username === 'string' ? params.username.trim() : '';
        const password = typeof params?.password === 'string' ? params.password : '';
        if (!username || !password) {
            throw hostError(400, 'invalid_params', '请填写管理员账号和密码');
        }
        if (!userDataDir) {
            throw hostError(503, 'auth_unavailable', '桌面端用户数据目录未初始化');
        }
        const forumConfigPath = path.join(userDataDir, 'forum.config.json');
        let forumConfig = {};
        try {
            if (await fs.pathExists(forumConfigPath)) {
                forumConfig = await fs.readJson(forumConfigPath) || {};
            }
        } catch (error) {
            logger.warn?.('[MobileHubHost] Failed to read forum.config.json:', error?.message || error);
            throw hostError(500, 'forum_config_read_failed', '桌面端读取管理员凭证失败');
        }

        const savedUsername = typeof forumConfig.username === 'string' ? forumConfig.username.trim() : '';
        const savedPassword = typeof forumConfig.password === 'string' ? forumConfig.password : '';
        if (!savedUsername || !savedPassword) {
            throw hostError(
                403,
                'admin_password_not_configured',
                '桌面端尚未设置管理员账号或密码，请先在桌面 VChat「用户身份」页填写并保存'
            );
        }

        const usernameOk = sha256Equal(username, savedUsername);
        const passwordOk = sha256Equal(password, savedPassword);
        if (!usernameOk || !passwordOk) {
            throw hostError(401, 'invalid_credentials', '管理员账号或密码错误');
        }

        const settings = settingsManager?.readSettings
            ? await settingsManager.readSettings().catch(() => ({}))
            : {};

        return {
            desktopSeed: {
                userName: typeof settings?.userName === 'string' && settings.userName.trim()
                    ? settings.userName.trim()
                    : '用户',
                adminUsername: savedUsername,
                serverUrl: typeof settings?.vcpServerUrl === 'string' ? settings.vcpServerUrl : '',
                apiKey: typeof settings?.vcpApiKey === 'string' ? settings.vcpApiKey : '',
                humanToolUrl: typeof settings?.vcpToolUrl === 'string' ? settings.vcpToolUrl : '',
                humanToolToken: typeof settings?.vcpToolKey === 'string' ? settings.vcpToolKey : '',
                fileKey: typeof settings?.fileKey === 'string' ? settings.fileKey : '',
                logUrl: typeof settings?.vcpLogUrl === 'string' ? settings.vcpLogUrl : '',
                logKey: typeof settings?.vcpLogKey === 'string' ? settings.vcpLogKey : '',
            },
        };
    }
    function getLiveMainWebContents() {
        const win = typeof getMainWindow === 'function' ? getMainWindow() : null;
        if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
            return win.webContents;
        }
        return null;
    }

    function emitItemsChanged(detail) {
        try {
            const webContents = getLiveMainWebContents();
            if (webContents) {
                webContents.send('items-changed', detail);
            }
        } catch (error) {
            logger.warn?.('[MobileHubHost] Failed to emit items-changed:', error?.message || error);
        }
    }

    function emitReloadAgentSettings(agentId) {
        try {
            const webContents = getLiveMainWebContents();
            if (webContents) {
                webContents.send('reload-agent-settings', { agentId });
            }
        } catch (error) {
            logger.warn?.('[MobileHubHost] Failed to emit reload-agent-settings:', error?.message || error);
        }
    }

    async function agentConfigExists(agentId) {
        if (!agentDir) return false;
        return fs.pathExists(path.join(agentDir, agentId, 'config.json'));
    }

    async function groupConfigExists(groupId) {
        if (!groupDir) return false;
        return fs.pathExists(path.join(groupDir, groupId, 'config.json'));
    }

    async function readOwnerConfigRaw(ownerType, ownerId) {
        if (ownerType === 'agent') {
            if (!await agentConfigExists(ownerId)) return null;
            if (agentConfigManager) {
                return agentConfigManager.readAgentConfig(ownerId).catch(() => null);
            }
            return fs.readJson(path.join(agentDir, ownerId, 'config.json')).catch(() => null);
        }
        return groupChat.getAgentGroupConfig(ownerId).catch(() => null);
    }

    async function handleOwnerCreate(params) {
        const { ownerType, name, config } = params || {};
        assertOwnerType(ownerType);
        const ownerId = assertSafeId(params?.ownerId, 'ownerId');
        const trimmedName = typeof name === 'string' ? name.trim() : '';
        if (!trimmedName) {
            throw hostError(400, 'invalid_params', '缺少有效的实体名称');
        }

        if (ownerType === 'agent') {
            if (await groupConfigExists(ownerId)) {
                throw hostError(409, 'owner_type_conflict', `ID ${ownerId} 已作为群组存在`);
            }
            if (await agentConfigExists(ownerId)) {
                return { ok: true, ownerId, created: false };
            }
            const sanitized = sanitizeConfigObject(config, OWNER_CREATE_FORBIDDEN_KEYS);
            if (sanitized.topics !== undefined) {
                sanitized.topics = sanitizeCreateTopics(sanitized.topics, '主要对话');
            }
            const res = await agentActions.createAgent(trimmedName, sanitized, { agentId: ownerId });
            if (!res?.success) {
                if (res?.code === 'AGENT_EXISTS') {
                    return { ok: true, ownerId, created: false };
                }
                if (res?.code === 'INVALID_TOPIC_ID') {
                    throw hostError(400, 'invalid_topic_id', res.error);
                }
                throw hostError(500, 'create_agent_failed', res?.error || '创建 Agent 失败');
            }
            emitItemsChanged({ action: 'created', ownerType: 'agent', ownerId });
            return { ok: true, ownerId, created: true };
        }

        if (await agentConfigExists(ownerId)) {
            throw hostError(409, 'owner_type_conflict', `ID ${ownerId} 已作为助手存在`);
        }
        if (await groupConfigExists(ownerId)) {
            const existing = await groupChat.getAgentGroupConfig(ownerId).catch(() => null);
            if (existing?.mode === 'game') {
                throw hostError(409, 'game_group_forbidden', '游戏群不支持移动端操作');
            }
            return { ok: true, ownerId, created: false };
        }
        const sanitized = sanitizeConfigObject(config, OWNER_CREATE_FORBIDDEN_KEYS);
        if (sanitized.mode === 'game') {
            throw hostError(400, 'invalid_group_mode', '不支持从移动端创建游戏群');
        }
        if (sanitized.topics !== undefined) {
            sanitized.topics = sanitizeCreateTopics(sanitized.topics, '主要群聊');
        }
        const res = await groupActions.createGroup(trimmedName, sanitized, { groupId: ownerId });
        if (!res?.success) {
            if (res?.code === 'GROUP_EXISTS') {
                return { ok: true, ownerId, created: false };
            }
            throw hostError(500, 'create_group_failed', res?.error || '创建群组失败');
        }
        emitItemsChanged({ action: 'created', ownerType: 'group', ownerId });
        return { ok: true, ownerId, created: true };
    }

    async function handleOwnerPatch(params) {
        const { ownerType, patch } = params || {};
        assertOwnerType(ownerType);
        const ownerId = assertSafeId(params?.ownerId, 'ownerId');
        if (!isPlainObject(patch)) {
            throw hostError(400, 'invalid_params', 'patch 必须是 JSON 对象');
        }
        const sanitized = sanitizeConfigObject(patch, OWNER_PATCH_FORBIDDEN_KEYS);

        if (ownerType === 'agent') {
            if (!await agentConfigExists(ownerId)) {
                throw hostError(404, 'owner_not_found', `Agent ${ownerId} 不存在`);
            }
            if (Object.keys(sanitized).length === 0) {
                return { ok: true };
            }
            const res = await agentActions.updateAgent(ownerId, sanitized);
            if (!res?.success) {
                if (/AGENT_DELETED/.test(res?.error || '')) {
                    throw hostError(404, 'owner_not_found', `Agent ${ownerId} 不存在`);
                }
                throw hostError(500, 'update_agent_failed', res?.error || '更新 Agent 配置失败');
            }
            emitItemsChanged({ action: 'updated', ownerType: 'agent', ownerId });
            emitReloadAgentSettings(ownerId);
            return { ok: true };
        }

        const existing = await groupChat.getAgentGroupConfig(ownerId).catch(() => null);
        if (!existing) {
            throw hostError(404, 'owner_not_found', `群组 ${ownerId} 不存在`);
        }
        if (existing.mode === 'game') {
            throw hostError(409, 'game_group_forbidden', '游戏群不支持移动端操作');
        }
        if (sanitized.mode === 'game') {
            throw hostError(400, 'invalid_group_mode', '不支持切换到游戏群模式');
        }
        if (Object.keys(sanitized).length === 0) {
            return { ok: true };
        }
        const res = await groupActions.updateGroup(ownerId, sanitized);
        if (!res?.success) {
            if (/不存在|已删除/.test(res?.error || '')) {
                throw hostError(404, 'owner_not_found', res.error);
            }
            if (/不能为空|不支持的群聊模式/.test(res?.error || '')) {
                throw hostError(400, 'invalid_group_config', res.error);
            }
            throw hostError(500, 'update_group_failed', res?.error || '更新群组配置失败');
        }
        emitItemsChanged({ action: 'updated', ownerType: 'group', ownerId });
        return { ok: true };
    }

    async function handleOwnerDelete(params) {
        const { ownerType } = params || {};
        assertOwnerType(ownerType);
        const ownerId = assertSafeId(params?.ownerId, 'ownerId');

        if (ownerType === 'agent') {
            if (!await agentConfigExists(ownerId)) {
                return { ok: true };
            }
            const res = await agentActions.deleteAgent(ownerId);
            if (!res?.success) {
                throw hostError(500, 'delete_agent_failed', res?.error || '删除 Agent 失败');
            }
            emitItemsChanged({ action: 'deleted', ownerType: 'agent', ownerId });
            return { ok: true };
        }

        const existing = await groupChat.getAgentGroupConfig(ownerId).catch(() => null);
        if (!existing) {
            return { ok: true };
        }
        if (existing.mode === 'game') {
            throw hostError(409, 'game_group_forbidden', '游戏群不支持移动端操作');
        }
        const res = await groupActions.deleteGroup(ownerId);
        if (!res?.success) {
            throw hostError(500, 'delete_group_failed', res?.error || '删除群组失败');
        }
        emitItemsChanged({ action: 'deleted', ownerType: 'group', ownerId });
        return { ok: true };
    }

    async function handleAvatarUpload(params) {
        const { ownerType, mimeType, filePath } = params || {};
        try {
            if (ownerType !== 'agent' && ownerType !== 'group' && ownerType !== 'user') {
                throw hostError(400, 'invalid_owner_type', `无效的头像 ownerType: ${ownerType}`);
            }
            const ownerId = ownerType === 'user'
                ? (typeof params?.ownerId === 'string' && params.ownerId.trim() ? assertSafeId(params.ownerId, 'ownerId') : 'user')
                : assertSafeId(params?.ownerId, 'ownerId');
            if (typeof filePath !== 'string' || !filePath.trim()) {
                throw hostError(400, 'invalid_params', '缺少头像临时文件路径');
            }
            const ext = extensionForAvatarMime(mimeType);
            if (!ext) {
                throw hostError(415, 'unsupported_media_type', `不支持的头像图片类型: ${mimeType || 'unknown'}`);
            }

            let buffer;
            try {
                buffer = await fs.readFile(filePath);
            } catch (error) {
                throw hostError(400, 'temp_file_read_failed', `读取头像临时文件失败: ${error.message}`);
            }
            if (!buffer || buffer.length === 0) {
                throw hostError(400, 'empty_avatar', '头像文件为空');
            }
            if (buffer.length > MAX_AVATAR_BYTES) {
                throw hostError(413, 'payload_too_large', '头像文件超过 20 MiB 上限');
            }

            const normalizedMime = String(mimeType).split(';')[0].trim().toLowerCase();
            const hash = crypto.createHash('sha256').update(buffer).digest('hex');
            const avatarData = {
                name: `avatar${ext}`,
                type: normalizedMime,
                buffer,
            };

            if (ownerType === 'user') {
                const res = await agentActions.saveUserAvatar(avatarData, { pauseSelectionListener: false });
                if (!res?.success) {
                    throw hostError(500, 'save_avatar_failed', res?.error || '保存用户头像失败');
                }
            } else if (ownerType === 'agent') {
                if (!await agentConfigExists(ownerId)) {
                    throw hostError(404, 'owner_not_found', `Agent ${ownerId} 不存在`);
                }
                const res = await agentActions.saveAgentAvatar(ownerId, avatarData, { pauseSelectionListener: false });
                if (!res?.success) {
                    if (/AGENT_DELETED/.test(res?.error || '')) {
                        throw hostError(404, 'owner_not_found', `Agent ${ownerId} 不存在`);
                    }
                    throw hostError(500, 'save_avatar_failed', res?.error || '保存 Agent 头像失败');
                }
                emitItemsChanged({ action: 'avatar-updated', ownerType: 'agent', ownerId });
                emitReloadAgentSettings(ownerId);
            } else {
                const existing = await groupChat.getAgentGroupConfig(ownerId).catch(() => null);
                if (!existing) {
                    throw hostError(404, 'owner_not_found', `群组 ${ownerId} 不存在`);
                }
                if (existing.mode === 'game') {
                    throw hostError(409, 'game_group_forbidden', '游戏群不支持移动端操作');
                }
                const res = await groupActions.saveGroupAvatar(ownerId, avatarData, { pauseSelectionListener: false });
                if (!res?.success) {
                    if (/不存在|已删除/.test(res?.error || '')) {
                        throw hostError(404, 'owner_not_found', res.error);
                    }
                    throw hostError(500, 'save_avatar_failed', res?.error || '保存群组头像失败');
                }
                emitItemsChanged({ action: 'avatar-updated', ownerType: 'group', ownerId });
            }

            return { ok: true, hash };
        } finally {
            if (typeof filePath === 'string' && filePath.trim()) {
                await fs.unlink(filePath).catch(() => {});
            }
        }
    }

    async function handleTopicCreate(params) {
        const { ownerType, title } = params || {};
        assertOwnerType(ownerType);
        const ownerId = assertSafeId(params?.ownerId, 'ownerId');
        const topicId = assertNormalTopicId(params?.topicId);
        const cleanTitle = typeof title === 'string' && title.trim() ? title.trim() : undefined;

        if (ownerType === 'agent') {
            if (!await agentConfigExists(ownerId)) {
                throw hostError(404, 'owner_not_found', `Agent ${ownerId} 不存在`);
            }
            const res = await chatActions.createAgentTopic(ownerId, cleanTitle, {
                topicId,
                creatorSource: 'mobile',
            });
            if (!res?.success) {
                if (res?.code === 'TOPIC_ARCHIVED') {
                    throw hostError(409, 'topic_archived', res.error);
                }
                if (/AGENT_DELETED/.test(res?.error || '')) {
                    throw hostError(404, 'owner_not_found', `Agent ${ownerId} 不存在`);
                }
                throw hostError(500, 'create_topic_failed', res?.error || '创建话题失败');
            }
            return { ok: true, topicId: res.topicId, created: res.created !== false };
        }

        const existing = await groupChat.getAgentGroupConfig(ownerId).catch(() => null);
        if (!existing) {
            throw hostError(404, 'owner_not_found', `群组 ${ownerId} 不存在`);
        }
        if (existing.mode === 'game') {
            throw hostError(409, 'game_group_forbidden', '游戏群不支持移动端操作');
        }
        const res = await groupActions.createGroupTopic(ownerId, cleanTitle, { topicId });
        if (!res?.success) {
            if (res?.code === 'TOPIC_ARCHIVED') {
                throw hostError(409, 'topic_archived', res.error);
            }
            if (res?.code === 'GROUP_NOT_FOUND') {
                throw hostError(404, 'owner_not_found', res.error);
            }
            throw hostError(500, 'create_topic_failed', res?.error || '创建群话题失败');
        }
        if (res.created !== false) {
            groupActions.notifyGroupTopicUpdated({
                groupId: ownerId,
                topicId: res.topicId,
                newTitle: res.topicName,
                topics: res.topics,
            });
        }
        return { ok: true, topicId: res.topicId, created: res.created !== false };
    }

    async function handleTopicPatch(params) {
        const { ownerType, title, unread } = params || {};
        assertOwnerType(ownerType);
        const ownerId = assertSafeId(params?.ownerId, 'ownerId');
        const topicId = assertNormalTopicId(params?.topicId);

        if (title !== undefined && (typeof title !== 'string' || !title.trim())) {
            throw hostError(400, 'invalid_params', '话题标题不能为空');
        }
        if (unread !== undefined && typeof unread !== 'boolean') {
            throw hostError(400, 'invalid_params', 'unread 必须为布尔值');
        }

        if (ownerType === 'agent') {
            if (!await agentConfigExists(ownerId)) {
                throw hostError(404, 'owner_not_found', `Agent ${ownerId} 不存在`);
            }
            const res = await chatActions.patchAgentTopic(ownerId, topicId, { title, unread });
            if (!res?.success) {
                if (/AGENT_DELETED/.test(res?.error || '')) {
                    throw hostError(404, 'owner_not_found', `Agent ${ownerId} 不存在`);
                }
                if (res?.code === 'TOPIC_NOT_FOUND' || /未找到话题|不存在|已删除/.test(res?.error || '')) {
                    throw hostError(404, 'topic_not_found', `话题 ${topicId} 不存在`);
                }
                if (res?.code === 'INVALID_TITLE' || res?.code === 'INVALID_PARAMS') {
                    throw hostError(400, 'invalid_params', res.error);
                }
                throw hostError(500, 'patch_topic_failed', res?.error || '更新话题失败');
            }
            return { ok: true };
        }

        const existing = await groupChat.getAgentGroupConfig(ownerId).catch(() => null);
        if (!existing) {
            throw hostError(404, 'owner_not_found', `群组 ${ownerId} 不存在`);
        }
        if (existing.mode === 'game') {
            throw hostError(409, 'game_group_forbidden', '游戏群不支持移动端操作');
        }
        if (title === undefined && unread === undefined) {
            if (!Array.isArray(existing.topics) || !existing.topics.some(t => t && t.id === topicId)) {
                throw hostError(404, 'topic_not_found', `群话题 ${topicId} 不存在`);
            }
            return { ok: true };
        }
        const res = await groupActions.patchGroupTopic(ownerId, topicId, { title, unread });
        if (!res?.success) {
            if (res?.code === 'TOPIC_NOT_FOUND') {
                throw hostError(404, 'topic_not_found', res.error);
            }
            if (res?.code === 'INVALID_TITLE') {
                throw hostError(400, 'invalid_params', res.error);
            }
            throw hostError(500, 'patch_topic_failed', res?.error || '更新群话题失败');
        }
        groupActions.notifyGroupTopicUpdated({
            groupId: ownerId,
            topicId,
            newTitle: res.topic?.name,
            topics: res.topics,
        });
        return { ok: true };
    }

    async function handleTopicDelete(params) {
        const { ownerType } = params || {};
        assertOwnerType(ownerType);
        const ownerId = assertSafeId(params?.ownerId, 'ownerId');
        const topicId = assertNormalTopicId(params?.topicId);

        if (ownerType === 'agent') {
            if (!await agentConfigExists(ownerId)) {
                return { ok: true };
            }
            const config = await readOwnerConfigRaw('agent', ownerId);
            if (Array.isArray(config?.archivedTopics) && config.archivedTopics.some(t => t && t.id === topicId)) {
                throw hostError(409, 'topic_archived', '已归档话题不支持直接删除，请先取消归档');
            }
            if (!Array.isArray(config?.topics) || !config.topics.some(t => t && t.id === topicId)) {
                return { ok: true };
            }
            const res = await chatActions.deleteAgentTopic(ownerId, topicId);
            if (!res?.success) {
                if (res?.code === 'TOPIC_DELETE_PROTECTED') {
                    throw hostError(409, 'topic_delete_protected', res.error);
                }
                if (res?.code === 'TOPIC_NOT_FOUND' || /未找到要删除的话题/.test(res?.error || '')) {
                    return { ok: true };
                }
                throw hostError(500, 'delete_topic_failed', res?.error || '删除话题失败');
            }
            notifyTopicLibraryChanged?.({
                itemType: 'agent',
                itemId: ownerId,
                kind: 'purge',
                topicIds: [topicId],
            });
            return {
                ok: true,
                ...(res.fallbackTopicId ? { fallbackTopicId: res.fallbackTopicId } : {}),
            };
        }

        const existing = await groupChat.getAgentGroupConfig(ownerId).catch(() => null);
        if (!existing) {
            return { ok: true };
        }
        if (existing.mode === 'game') {
            throw hostError(409, 'game_group_forbidden', '游戏群不支持移动端操作');
        }
        if (Array.isArray(existing.archivedTopics) && existing.archivedTopics.some(t => t && t.id === topicId)) {
            throw hostError(409, 'topic_archived', '已归档话题不支持直接删除，请先取消归档');
        }
        if (!Array.isArray(existing.topics) || !existing.topics.some(t => t && t.id === topicId)) {
            return { ok: true };
        }
        const res = await groupActions.deleteGroupTopic(ownerId, topicId);
        if (!res?.success) {
            if (res?.code === 'TOPIC_DELETE_PROTECTED') {
                throw hostError(409, 'topic_delete_protected', res.error);
            }
            if (res?.code === 'TOPIC_NOT_FOUND') {
                return { ok: true };
            }
            throw hostError(500, 'delete_topic_failed', res?.error || '删除群话题失败');
        }
        groupActions.notifyGroupTopicUpdated({
            groupId: ownerId,
            topicId: null,
            deletedTopicId: topicId,
            topics: res.remainingTopics,
        });
        notifyTopicLibraryChanged?.({
            itemType: 'group',
            itemId: ownerId,
            kind: 'purge',
            topicIds: [topicId],
        });
        return {
            ok: true,
            ...(res.fallbackTopicId ? { fallbackTopicId: res.fallbackTopicId } : {}),
        };
    }

    async function handleTopicBranch(params) {
        const { ownerType, ownerId, sourceTopicId, upToMsgId, newTopicId, title } = params || {};
        const res = await chatActions.branchTopic({
            ownerType,
            ownerId,
            sourceTopicId,
            upToMsgId,
            newTopicId,
            title,
        });
        if (!res?.success) {
            throw hostError(
                Number.isInteger(res?.status) ? res.status : 500,
                res?.code || 'branch_topic_failed',
                res?.error || '创建分支话题失败'
            );
        }
        if (ownerType === 'group' && res.created) {
            groupActions.notifyGroupTopicUpdated({
                groupId: ownerId,
                topicId: res.topicId,
                newTitle: res.title,
                topics: res.topics,
            });
        }
        return {
            ok: true,
            topicId: res.topicId,
            msgCount: res.msgCount,
        };
    }

    async function handleTopicArchive(params) {
        const { ownerType } = params || {};
        assertOwnerType(ownerType);
        const ownerId = assertSafeId(params?.ownerId, 'ownerId');
        const topicId = assertNormalTopicId(params?.topicId);

        if (!archiveHost?.move) {
            throw hostError(503, 'archive_unavailable', '归档服务不可用');
        }
        await waitForTopicArchive();

        const beforeConfig = await readOwnerConfigRaw(ownerType, ownerId);
        if (!beforeConfig) {
            throw hostError(404, 'owner_not_found', `${ownerType === 'agent' ? 'Agent' : '群组'} ${ownerId} 不存在`);
        }
        if (ownerType === 'group' && beforeConfig.mode === 'game') {
            throw hostError(409, 'game_group_forbidden', '游戏群不支持归档操作');
        }
        const alreadyArchived = Array.isArray(beforeConfig.archivedTopics)
            ? beforeConfig.archivedTopics.find(t => t && t.id === topicId)
            : null;
        if (alreadyArchived && !(beforeConfig.topics || []).some(t => t && t.id === topicId)) {
            return { ok: true, archivedAt: alreadyArchived.archivedAt ?? Date.now() };
        }
        if (!Array.isArray(beforeConfig.topics) || !beforeConfig.topics.some(t => t && t.id === topicId)) {
            throw hostError(404, 'topic_not_found', `话题 ${topicId} 不存在`);
        }

        try {
            await archiveHost.move({ itemType: ownerType, itemId: ownerId, topicId }, 'archive');
        } catch (error) {
            if (error?.code === 'TOPIC_BUSY' || error?.code === 'TOPIC_ARCHIVE_PENDING' || error?.code === 'TOPIC_ARCHIVE_BUSY') {
                throw hostError(409, 'topic_busy', error.message || '话题正在回复中');
            }
            if (error?.code === 'TOPIC_ARCHIVE_COORDINATOR_UNVERIFIED') {
                throw hostError(503, 'archive_unavailable', error.message || '归档协调器未就绪');
            }
            if (error?.code === 'TOPIC_LOCATION_CONFLICT') {
                const afterErr = await readOwnerConfigRaw(ownerType, ownerId);
                const archivedRow = (afterErr?.archivedTopics || []).find(t => t && t.id === topicId);
                if (archivedRow) {
                    return { ok: true, archivedAt: archivedRow.archivedAt ?? Date.now() };
                }
                throw hostError(409, 'topic_location_conflict', error.message || '话题归档状态冲突');
            }
            if (error?.code === 'ENOENT') {
                throw hostError(404, 'topic_not_found', error.message || '话题或归属目录不存在');
            }
            throw hostError(500, 'archive_topic_failed', error?.message || '归档话题失败');
        }

        const afterConfig = await readOwnerConfigRaw(ownerType, ownerId);
        const archivedRow = (afterConfig?.archivedTopics || []).find(t => t && t.id === topicId);
        const archivedAt = Number.isFinite(archivedRow?.archivedAt) ? archivedRow.archivedAt : Date.now();

        notifyTopicLibraryChanged?.({
            itemType: ownerType,
            itemId: ownerId,
            kind: 'archive',
            topicIds: [topicId],
        });
        return { ok: true, archivedAt };
    }

    async function handleTopicUnarchive(params) {
        const { ownerType } = params || {};
        assertOwnerType(ownerType);
        const ownerId = assertSafeId(params?.ownerId, 'ownerId');
        const topicId = assertNormalTopicId(params?.topicId);

        if (!archiveHost?.move) {
            throw hostError(503, 'archive_unavailable', '归档服务不可用');
        }
        await waitForTopicArchive();

        const beforeConfig = await readOwnerConfigRaw(ownerType, ownerId);
        if (!beforeConfig) {
            throw hostError(404, 'owner_not_found', `${ownerType === 'agent' ? 'Agent' : '群组'} ${ownerId} 不存在`);
        }
        if (ownerType === 'group' && beforeConfig.mode === 'game') {
            throw hostError(409, 'game_group_forbidden', '游戏群不支持归档操作');
        }
        const alreadyActive = Array.isArray(beforeConfig.topics)
            && beforeConfig.topics.some(t => t && t.id === topicId);
        const isArchived = Array.isArray(beforeConfig.archivedTopics)
            && beforeConfig.archivedTopics.some(t => t && t.id === topicId);
        if (alreadyActive && !isArchived) {
            return { ok: true };
        }
        if (!isArchived) {
            throw hostError(404, 'topic_not_found', `已归档话题 ${topicId} 不存在`);
        }

        try {
            await archiveHost.move({ itemType: ownerType, itemId: ownerId, topicId }, 'restore');
        } catch (error) {
            if (error?.code === 'TOPIC_BUSY' || error?.code === 'TOPIC_ARCHIVE_PENDING' || error?.code === 'TOPIC_ARCHIVE_BUSY') {
                throw hostError(409, 'topic_busy', error.message || '话题正在归档操作中');
            }
            if (error?.code === 'TOPIC_ARCHIVE_COORDINATOR_UNVERIFIED') {
                throw hostError(503, 'archive_unavailable', error.message || '归档协调器未就绪');
            }
            if (error?.code === 'TOPIC_LOCATION_CONFLICT') {
                const afterErr = await readOwnerConfigRaw(ownerType, ownerId);
                if ((afterErr?.topics || []).some(t => t && t.id === topicId)) {
                    return { ok: true };
                }
                throw hostError(409, 'topic_location_conflict', error.message || '话题恢复状态冲突');
            }
            if (error?.code === 'ENOENT') {
                throw hostError(404, 'topic_not_found', error.message || '归档话题不存在');
            }
            throw hostError(500, 'unarchive_topic_failed', error?.message || '恢复话题失败');
        }

        notifyTopicLibraryChanged?.({
            itemType: ownerType,
            itemId: ownerId,
            kind: 'restore',
            topicIds: [topicId],
        });
        return { ok: true };
    }

    const handlers = {
        'auth.login': handleAuthLogin,
        'owner.create': handleOwnerCreate,
        'owner.patch': handleOwnerPatch,
        'owner.delete': handleOwnerDelete,
        'avatar.upload': handleAvatarUpload,
        'topic.create': handleTopicCreate,
        'topic.patch': handleTopicPatch,
        'topic.delete': handleTopicDelete,
        'topic.branch': handleTopicBranch,
        'topic.archive': handleTopicArchive,
        'topic.unarchive': handleTopicUnarchive,
    };

    return async function dispatchHostCall(frame) {
        const op = typeof frame?.op === 'string' ? frame.op : '';
        const handler = Object.prototype.hasOwnProperty.call(handlers, op) ? handlers[op] : null;
        if (!handler) {
            throw hostError(400, 'unknown_host_op', `不支持的主进程操作: ${op}`);
        }
        return handler(frame.params || {});
    };
}

module.exports = {
    createHostActionHandler,
    hostError,
};
