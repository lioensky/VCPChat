const fs = require('fs-extra');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

const AVATAR_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'];
const agentAvatarCache = new Map();

async function resolveAgentAvatarUrl(agentDir, cacheBust = false) {
    if (!cacheBust && agentAvatarCache.has(agentDir)) {
        return agentAvatarCache.get(agentDir);
    }
    for (const ext of AVATAR_EXTS) {
        const p = path.join(agentDir, `avatar${ext}`);
        if (await fs.pathExists(p)) {
            const url = pathToFileURL(p).toString();
            const finalUrl = cacheBust ? `${url}?t=${Date.now()}` : url;
            agentAvatarCache.set(agentDir, finalUrl);
            return finalUrl;
        }
    }
    agentAvatarCache.set(agentDir, null);
    return null;
}

const PROMPT_COMMANDS = new Set([
    'GetPromptMode',
    'SetPromptMode',
    'GetActivePrompt',
    'SetOriginalPrompt',
    'GetModularBlocks',
    'AddBlock',
    'UpdateBlock',
    'DeleteBlock',
    'MoveBlock',
    'AddVariant',
    'UpdateVariant',
    'DeleteVariant',
    'SelectVariant',
    'HideBlock',
    'RestoreBlock',
    'GetWarehouses',
    'CreateWarehouse',
    'RenameWarehouse',
    'DeleteWarehouse',
    'ListPresets',
    'SetPreset',
    'SetPresetContent',
]);

const TOPIC_COMMANDS = new Set([
    'ListAgents',
    'ListGroups',
    'ListRecentTopics',
    'CreateTopic',
    'CreateFlowlockTopic',
    'CheckNewTopics',
    'CheckUnreadMessages',
    'ReplyToTopic',
    'CheckTopicOwnership',
    'InviteGuest',
]);

const SETTLED_TURN_PHASES = new Set(['completed', 'cancelled', 'failed', 'retracted']);
const MAX_INVITED_GUESTS = 8;
const MAX_INVITE_PROMPT_LENGTH = 2000;

function isSafePathSegment(value) {
    return typeof value === 'string'
        && value.length > 0
        && value.trim() === value
        && !/[<>:"/\\|?*\x00-\x1f\x7f]|\.$/u.test(value)
        && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(value);
}

function createGuestInviteCoordinator({ core, agentConfigManager, submission, updateGuests, logger = console } = {}) {
    if (!core || typeof core.findActiveTurnByInviteCap !== 'function' || typeof core.getActiveTurn !== 'function' || typeof core.onFinished !== 'function') {
        throw new TypeError('createGuestInviteCoordinator 缺少聊天核心接口。');
    }
    if (!agentConfigManager || typeof agentConfigManager.readAgentConfig !== 'function') {
        throw new TypeError('createGuestInviteCoordinator 缺少 agentConfigManager。');
    }
    if (!submission || typeof submission.submit !== 'function') {
        throw new TypeError('createGuestInviteCoordinator 缺少 submission。');
    }
    if (typeof updateGuests !== 'function') {
        throw new TypeError('createGuestInviteCoordinator 缺少 updateGuests。');
    }

    const stagedByReplyId = new Map();
    const consumedReplyIds = new Set();
    const normalizeKey = id => (typeof agentConfigManager.normalizeId === 'function'
        ? agentConfigManager.normalizeId(id)
        : String(id).toLowerCase());

    async function handleFinished({ id, topic, phase } = {}) {
        const staged = id ? stagedByReplyId.get(id) : null;
        if (id) {
            stagedByReplyId.delete(id);
            consumedReplyIds.delete(id);
        }
        if (!staged || phase !== 'completed') return;
        if (topic?.ownerType !== 'agent' || topic.ownerId !== staged.hostAgentId || topic.topicId !== staged.topicId) {
            logger.warn?.(`[GuestInviteCoordinator] 忽略话题不匹配的访客邀请结算: ${id}`);
            return;
        }
        try {
            const updated = await updateGuests(
                agentConfigManager,
                staged.hostAgentId,
                staged.topicId,
                staged.guestIds,
                { merge: true }
            );
            if (!updated?.success) {
                logger.error?.(`[GuestInviteCoordinator] 更新 allowedGuests 失败 (${staged.hostAgentId}/${staged.topicId}): ${updated?.error || '未知错误'}`);
                return;
            }
            const speakers = staged.returnToHost ? [...staged.guestIds, staged.hostAgentId] : staged.guestIds;
            await submission.submit({
                scope: { itemType: 'agent', itemId: staged.hostAgentId, topicId: staged.topicId },
                triggerPolicy: 'reply',
                speakers,
                ...(staged.invitePrompt ? { invitePrompt: staged.invitePrompt } : {}),
            });
        } catch (error) {
            logger.error?.(`[GuestInviteCoordinator] 结算后投递访客邀请失败 (${id}):`, error);
        }
    }

    const stopListening = core.onFinished(payload => { void handleFinished(payload); });

    async function stageInvite({ args = {} } = {}) {
        // 严格忽略 args.caller_name / sender_id / sender_name / topic_id / owner_id / maid / valet / _vcpContext 与 executionContext。
        const token = typeof args.turn_token === 'string' ? args.turn_token.trim() : '';
        if (!token) {
            throw new Error('缺少有效的 turn_token，无法核验当前话题主回合授权。');
        }
        const turn = core.findActiveTurnByInviteCap(token);
        if (!turn || !turn.replyId || !turn.topic) {
            throw new Error('turn_token 无效或对应回合已结束。');
        }
        const { ownerType, ownerId: hostAgentId, topicId } = turn.topic;
        if (ownerType !== 'agent' || !isSafePathSegment(hostAgentId) || !isSafePathSegment(topicId)) {
            throw new Error('仅支持单聊主场话题邀请访客。');
        }
        if (turn.speaker) {
            throw new Error('访客回合不得继续邀请其他访客。');
        }
        if (!turn.questionId) {
            throw new Error('仅允许在真实新鲜用户轮次中邀请访客。');
        }
        if (SETTLED_TURN_PHASES.has(turn.phase)) {
            throw new Error('当前回合已结束，无法登记访客邀请。');
        }
        if (consumedReplyIds.has(turn.replyId)) {
            throw new Error('本回合的访客邀请令牌已使用，请勿重复调用。');
        }

        if (!Array.isArray(args.guests) || args.guests.length < 1 || args.guests.length > MAX_INVITED_GUESTS) {
            throw new TypeError(`guests 必须为包含 1 到 ${MAX_INVITED_GUESTS} 个助手 ID 的数组。`);
        }
        if (!args.guests.every(isSafePathSegment)) {
            throw new TypeError('guests 中包含非法的助手 ID。');
        }
        const hostKey = normalizeKey(hostAgentId);
        const seen = new Set([hostKey]);
        const guestIds = [];
        for (const id of args.guests) {
            const key = normalizeKey(id);
            if (seen.has(key)) continue;
            seen.add(key);
            guestIds.push(id);
        }
        if (guestIds.length === 0) {
            throw new TypeError('剔除话题主自身后，guests 不能为空。');
        }

        if (args.return_to_host !== undefined && typeof args.return_to_host !== 'boolean') {
            throw new TypeError('return_to_host 必须为布尔值。');
        }
        const returnToHost = args.return_to_host === true;

        let invitePrompt;
        if (args.prompt !== undefined && args.prompt !== null) {
            if (typeof args.prompt !== 'string') {
                throw new TypeError('prompt 必须为字符串。');
            }
            const trimmed = args.prompt.trim();
            if (trimmed.length > MAX_INVITE_PROMPT_LENGTH) {
                throw new TypeError(`prompt 长度不能超过 ${MAX_INVITE_PROMPT_LENGTH} 字符。`);
            }
            if (trimmed) invitePrompt = trimmed;
        }

        for (const guestId of guestIds) {
            let config;
            try {
                config = await agentConfigManager.readAgentConfig(guestId, { allowDefault: false });
            } catch {
                throw new Error(`未找到受邀助手配置: ${guestId}`);
            }
            if (!config || typeof config !== 'object' || Array.isArray(config) || config.error) {
                throw new Error(`受邀助手配置不可用: ${guestId}`);
            }
        }

        // 异步读配置后二次核验回合仍在活跃态且尚未被并发消费。
        const liveTurn = core.getActiveTurn(turn.replyId);
        if (!liveTurn || SETTLED_TURN_PHASES.has(liveTurn.phase)) {
            throw new Error('当前回合已结束，无法登记访客邀请。');
        }
        if (consumedReplyIds.has(turn.replyId)) {
            throw new Error('本回合的访客邀请令牌已使用，请勿重复调用。');
        }

        consumedReplyIds.add(turn.replyId);
        stagedByReplyId.set(turn.replyId, {
            replyId: turn.replyId,
            hostAgentId,
            topicId,
            guestIds,
            invitePrompt,
            returnToHost,
        });
        return {
            success: true,
            staged: true,
            hostAgentId,
            topicId,
            guests: [...guestIds],
            returnToHost,
            willRunAfterTurn: true,
        };
    }

    return {
        stageInvite,
        dispose() {
            stopListening?.();
            stagedByReplyId.clear();
            consumedReplyIds.clear();
        },
    };
}

function validateId(value, label = 'identifier') {
    if (typeof value !== 'string' || !value.trim()) {
        throw new TypeError(`${label} 不能为空。`);
    }
    const normalized = value.trim();
    if (
        /[<>:"/\\|?*\x00-\x1f]/.test(normalized)
        || normalized === '.'
        || normalized === '..'
        || /[. ]$/.test(normalized)
    ) {
        throw new TypeError(`${label} 非法。`);
    }
    return normalized;
}

function clone(value) {
    return typeof structuredClone === 'function'
        ? structuredClone(value)
        : JSON.parse(JSON.stringify(value));
}

function blockText(block) {
    if (!block || block.disabled) return '';
    if (block.type === 'newline') return '\n';
    const selected = Number.isInteger(block.selectedVariant) ? block.selectedVariant : 0;
    return Array.isArray(block.variants)
        ? (block.variants[selected] ?? block.content ?? '')
        : (block.content ?? '');
}

function activePrompt(config, mode = config?.promptMode || 'original') {
    if (mode === 'original') {
        return config?.originalSystemPrompt ?? config?.systemPrompt ?? '';
    }
    if (mode === 'preset') {
        return config?.presetSystemPrompt ?? '';
    }
    if (mode === 'modular') {
        if (typeof config?.advancedSystemPrompt === 'string') {
            return config.advancedSystemPrompt;
        }
        return (config?.advancedSystemPrompt?.blocks || []).map(blockText).join('');
    }
    throw new TypeError(`未知提示词模式: ${mode}`);
}

function ensurePromptState(config) {
    const state = config.advancedSystemPrompt;
    if (state && typeof state === 'object' && !Array.isArray(state)) {
        return {
            ...state,
            blocks: Array.isArray(state.blocks) ? clone(state.blocks) : [],
            hiddenBlocks: state.hiddenBlocks && typeof state.hiddenBlocks === 'object'
                ? clone(state.hiddenBlocks)
                : { default: [] },
            warehouseOrder: Array.isArray(state.warehouseOrder)
                ? [...state.warehouseOrder]
                : ['default'],
        };
    }
    return {
        blocks: typeof state === 'string' && state
            ? [{ id: `block_${crypto.randomUUID()}`, type: 'text', content: state, disabled: false }]
            : [],
        hiddenBlocks: { default: [] },
        warehouseOrder: ['default'],
    };
}

function pluginMessage(agent, content, senderName, metadata = {}, senderAgent = null) {
    const timestamp = Date.now();
    const effectiveAgent = senderAgent || agent;
    return {
        role: 'assistant',
        name: senderName,
        content,
        timestamp,
        id: `msg_${timestamp}_assistant_${crypto.randomUUID()}`,
        isThinking: false,
        avatarUrl: effectiveAgent.avatarUrl || null,
        avatarColor: effectiveAgent.avatarColor || 'rgb(96,106,116)',
        isGroupMessage: false,
        agentId: effectiveAgent.id,
        finishReason: 'completed',
        _metadata: {
            createdBy: 'plugin',
            createdAt: timestamp,
            speaker_agent_id: effectiveAgent.id,
            speaker_name: senderName,
            ...metadata,
        },
    };
}

class PluginAgentOperationService {
    constructor({
        agentDir,
        userDataDir,
        agentConfigManager,
        historyMutationQueue,
        appDataRoot,
        logger = console,
        idempotencyTtlMs = 10 * 60 * 1000,
        topicDelivery = null,
        topicResolver = null,
        guestInviteCoordinator = null,
    } = {}) {
        if (!agentDir || !userDataDir || !agentConfigManager || !historyMutationQueue) {
            throw new TypeError('PluginAgentOperationService 缺少必需依赖。');
        }
        this.agentDir = agentDir;
        this.userDataDir = userDataDir;
        this.agentConfigManager = agentConfigManager;
        this.historyMutationQueue = historyMutationQueue;
        this.appDataRoot = appDataRoot || path.dirname(agentDir);
        this.groupDir = path.join(this.appDataRoot, 'AgentGroups');
        this.logger = logger;
        this.idempotencyTtlMs = idempotencyTtlMs;
        this.topicDelivery = topicDelivery;
        this.topicResolver = topicResolver;
        this.guestInviteCoordinator = guestInviteCoordinator;
        this.completedRequests = new Map();
        this.runningRequests = new Map();
    }

    assertCommand(domain, command) {
        const allowlist = domain === 'prompt' ? PROMPT_COMMANDS : TOPIC_COMMANDS;
        if (!allowlist.has(command)) {
            throw new Error(`插件命令不在白名单中: ${command}`);
        }
    }

    cleanupIdempotency(now = Date.now()) {
        for (const [key, entry] of this.completedRequests) {
            if (now - entry.completedAt > this.idempotencyTtlMs) {
                this.completedRequests.delete(key);
            }
        }
    }

    runIdempotent(domain, command, requestId, operation) {
        if (!requestId) return operation();
        this.cleanupIdempotency();
        const key = `${domain}:${command}:${requestId}`;
        if (this.completedRequests.has(key)) {
            return Promise.resolve(clone(this.completedRequests.get(key).result));
        }
        if (this.runningRequests.has(key)) return this.runningRequests.get(key);
        const promise = Promise.resolve()
            .then(operation)
            .then(result => {
                this.completedRequests.set(key, { completedAt: Date.now(), result: clone(result) });
                return result;
            })
            .finally(() => this.runningRequests.delete(key));
        this.runningRequests.set(key, promise);
        return promise;
    }

    async findAgent(query, { dispatchTarget = false } = {}) {
        const requested = validateId(query, 'Agent');
        const requestedLower = requested.toLowerCase();
        const folders = await fs.readdir(this.agentDir, { withFileTypes: true });

        // 1. ID 精确匹配
        const exactFolder = folders.find(entry => entry.isDirectory() && entry.name === requested);
        if (exactFolder) {
            const config = await this.agentConfigManager.readAgentConfig(exactFolder.name);
            const avatarUrl = await resolveAgentAvatarUrl(path.join(this.agentDir, exactFolder.name));
            return { ...config, id: exactFolder.name, avatarUrl: avatarUrl || config.avatarUrl || null };
        }

        // 收集所有候选并计算匹配层级
        const candidates = [];
        for (const entry of folders) {
            if (!entry.isDirectory()) continue;
            try {
                const config = await this.agentConfigManager.readAgentConfig(entry.name);
                if (typeof config.name === 'string') {
                    const candidateLower = config.name.toLowerCase();
                    let tier = 0;
                    if (candidateLower === requestedLower) {
                        tier = 3;
                    } else if (dispatchTarget) {
                        tier = candidateLower.includes(requestedLower) ? 1 : 0;
                    } else if (candidateLower.startsWith(requestedLower)) {
                        tier = 2;
                    } else if (candidateLower.includes(requestedLower) || requestedLower.includes(candidateLower)) {
                        tier = 1;
                    }

                    if (tier > 0) {
                        candidates.push({ config, id: entry.name, tier });
                    }
                }
            } catch (error) {
                this.logger.warn?.(`[PluginAgentOperationService] 跳过无效 Agent ${entry.name}: ${error.message}`);
            }
        }

        if (candidates.length === 0) throw new Error(`未找到 Agent: ${requested}`);

        // 按优先级降序排序 (精确 > 前缀 > 双向包含)
        candidates.sort((a, b) => b.tier - a.tier);

        const best = candidates[0];
        const tied = candidates.filter(candidate => candidate.tier === best.tier);
        if (tied.length > 1) {
            const choices = (dispatchTarget ? tied : candidates).map(candidate =>
                `- ${candidate.config.name}（ID: ${candidate.id}）`).join('\n');
            throw new Error(`Agent 名称匹配不唯一: ${requested}；请使用完整名称或 Agent ID。\n候选：\n${choices}`);
        }
        const avatarUrl = await resolveAgentAvatarUrl(path.join(this.agentDir, best.id));
        return {
            ...best.config,
            id: best.id,
            type: 'agent',
            avatarUrl: avatarUrl || best.config.avatarUrl || null
        };
    }

    async listAllOwners(requestedType = null) {
        if (requestedType !== null && requestedType !== undefined && !['agent', 'group'].includes(requestedType)) {
            throw new TypeError('target_type 必须为 agent 或 group');
        }
        const types = requestedType ? [requestedType] : ['agent', 'group'];
        const owners = [];
        for (const type of types) {
            const root = type === 'agent' ? this.agentDir : this.groupDir;
            let entries;
            try {
                entries = await fs.readdir(root, { withFileTypes: true });
            } catch (error) {
                if (error.code === 'ENOENT') continue;
                throw error;
            }
            for (const entry of entries) {
                if (!entry.isDirectory()) continue;
                try {
                    const config = type === 'agent'
                        ? await this.agentConfigManager.readAgentConfig(entry.name)
                        : await fs.readJson(path.join(root, entry.name, 'config.json'));
                    if (!config || typeof config !== 'object') continue;
                    owners.push({
                        ...config,
                        id: entry.name,
                        name: typeof config.name === 'string' && config.name.trim() ? config.name.trim() : entry.name,
                        type,
                        topics: Array.isArray(config.topics) ? config.topics : [],
                    });
                } catch (error) {
                    this.logger.warn?.(`[TopicSponsor] 跳过无效 ${type} ${entry.name}: ${error.message}`);
                }
            }
        }
        return owners;
    }

    async findOwner(query, requestedType = null) {
        const requested = validateId(query, 'Agent');
        const requestedLower = requested.toLowerCase();
        const owners = await this.listAllOwners(requestedType);

        const exactIdMatches = owners.filter(owner => owner.id === requested);
        if (exactIdMatches.length === 1) {
            const matched = exactIdMatches[0];
            if (matched.type === 'agent') {
                const avatarUrl = await resolveAgentAvatarUrl(path.join(this.agentDir, matched.id));
                return { ...matched, avatarUrl: avatarUrl || matched.avatarUrl || null };
            }
            return matched;
        }

        const candidates = [];
        for (const owner of owners) {
            if (typeof owner.name !== 'string') continue;
            const candidateLower = owner.name.toLowerCase();
            let tier = 0;
            if (candidateLower === requestedLower) {
                tier = 3;
            } else if (candidateLower.startsWith(requestedLower)) {
                tier = 2;
            } else if (candidateLower.includes(requestedLower) || requestedLower.includes(candidateLower)) {
                tier = 1;
            }
            if (tier > 0) {
                candidates.push({ owner, tier });
            }
        }

        if (candidates.length === 0) {
            throw new Error(`未找到 Agent 或群: ${requested}`);
        }

        candidates.sort((a, b) => b.tier - a.tier);
        const best = candidates[0];
        const tied = candidates.filter(candidate => candidate.tier === best.tier);
        if (tied.length > 1) {
            const choices = tied.map(candidate =>
                `- ${candidate.owner.name}（${candidate.owner.type}, ID: ${candidate.owner.id}）`).join('\n');
            throw new Error(`名称匹配不唯一: ${requested}；请使用完整名称或 ID，可用 target_type 区分类型。\n候选：\n${choices}`);
        }

        const winner = best.owner;
        if (winner.type === 'agent') {
            const avatarUrl = await resolveAgentAvatarUrl(path.join(this.agentDir, winner.id));
            return { ...winner, avatarUrl: avatarUrl || winner.avatarUrl || null };
        }
        return winner;
    }

    // direct 插件提交修改意图；话题来自宿主上下文，不能从工具参数反推调用身份。
    async updateAssistantHistory(filePath, caller, transform) {
        const queue = this.historyMutationQueue;
        if (!queue.core) throw new Error('聊天核心不可用');
        const group = Boolean(caller?.groupId || caller?.ownerType === 'group');
        const itemId = validateId(group ? caller.groupId || caller.ownerId : caller?.agentId || caller?.ownerId, 'ownerId');
        const topicId = validateId(caller?.topicId || caller?.currentTopicId, 'topicId');
        const agentId = group ? validateId(caller.agentId, 'agentId') : itemId;
        if (path.relative(queue.getHistoryPath(itemId, topicId), path.resolve(filePath)) !== '') {
            throw new Error('UpdateHistory 仅允许当前话题');
        }
        let pinned;
        await queue.mutate({ itemId, topicId, itemType: group ? 'group' : 'agent' }, history => {
            // 冲突重算仍指向第一次命中的消息；不能把替换悄悄转移到另一条相似消息。
            for (const entry of history) {
                if (entry?.role !== 'assistant' || typeof entry.content !== 'string') continue;
                if ((group || entry.agentId) && entry.agentId !== agentId) continue;
                if (pinned && (entry.id !== pinned.id || entry.content !== pinned.content || !pinned.id)) continue;
                const next = transform(entry.content);
                if (typeof next !== 'string') continue;
                pinned ??= { id: entry.id, content: entry.content };
                entry.content = next;
                return history;
            }
            throw new Error(pinned ? '目标消息已变化，请重新确认' : '未找到可替换的本人发言');
        }, { requireExisting: true });
    }

    async resolveOwnerByTopicId(topicId, requestedType = null) {
        const validTopicId = validateId(topicId, 'topic_id');
        const owners = await this.listAllOwners(requestedType);
        const matches = [];
        for (const owner of owners) {
            const topic = owner.topics.find(item => item && item.id === validTopicId);
            if (topic) {
                matches.push({ owner, selectedTopic: topic, topicId: validTopicId });
            }
        }
        if (matches.length === 0) {
            throw new Error(`话题 ${validTopicId} 不存在。`);
        }
        if (matches.length > 1) {
            const choices = matches.map(m => `- ${m.owner.name}（${m.owner.type}, ID: ${m.owner.id}）`).join('\n');
            throw new Error(`话题ID归属不唯一: ${validTopicId}；请指定 maid 或 target_type。\n候选：\n${choices}`);
        }
        const winner = matches[0];
        if (winner.owner.type === 'agent') {
            const avatarUrl = await resolveAgentAvatarUrl(path.join(this.agentDir, winner.owner.id));
            winner.owner = { ...winner.owner, avatarUrl: avatarUrl || winner.owner.avatarUrl || null };
        }
        return winner;
    }

    async resolveTopicTarget(args = {}, { requireTopicId = false } = {}) {
        const requestedType = args.target_type;
        const rawOwnerQuery = args.maid ?? args.group ?? args.owner ?? args.query;
        const hasOwnerQuery = rawOwnerQuery !== undefined && rawOwnerQuery !== null && String(rawOwnerQuery).trim() !== '';
        const topicId = args.topic_id ? validateId(args.topic_id, 'topic_id') : null;

        if (requireTopicId && !topicId) {
            throw new TypeError('topic_id 不能为空。');
        }

        if (topicId && !hasOwnerQuery) {
            return this.resolveOwnerByTopicId(topicId, requestedType);
        }

        if (hasOwnerQuery) {
            let owner = null;
            let ownerLookupError = null;
            try {
                owner = await this.findOwner(rawOwnerQuery, requestedType);
            } catch (error) {
                ownerLookupError = error;
                // 若存在路径穿越等非法字符或非法 target_type 参数，立即阻断；若仅是名称不唯一但提供了明确 topicId，允许后续尝试按唯一 topicId 消歧
                if (/非法|target_type 必须为/.test(error.message) || (!topicId && /不唯一/.test(error.message))) {
                    throw error;
                }
            }

            if (owner) {
                if (!topicId) {
                    return { owner, selectedTopic: null, topicId: null };
                }
                const selectedTopic = owner.topics.find(topic => topic && topic.id === topicId);
                if (selectedTopic) {
                    return { owner, selectedTopic, topicId };
                }
                try {
                    return await this.resolveOwnerByTopicId(topicId, requestedType);
                } catch {
                    throw new Error(`话题 ${topicId} 不存在。`);
                }
            }

            if (topicId) {
                return this.resolveOwnerByTopicId(topicId, requestedType);
            }
            throw ownerLookupError || new Error(`未找到目标: ${rawOwnerQuery}`);
        }

        const fallbackOwner = await this.findOwner(rawOwnerQuery, requestedType);
        return { owner: fallbackOwner, selectedTopic: null, topicId };
    }

    async readAgent(agentId) {
        const id = validateId(agentId, 'agentId');
        const config = await this.agentConfigManager.readAgentConfig(id);
        return { ...config, id };
    }

    async updateAgent(agentId, updater) {
        const id = validateId(agentId, 'agentId');
        let operationResult;
        const update = await this.agentConfigManager.updateAgentConfig(id, current => {
            const next = updater(clone(current));
            if (!next || typeof next.config !== 'object') {
                throw new Error('插件配置操作未返回有效配置。');
            }
            operationResult = next.result;
            return next.config;
        });
        return { result: operationResult, config: update.config };
    }

    /**
     * MobileSync 专用 Agent Owner 配置提交。
     * 只接受已由同步 DTO 层筛选出的字段，并在锁内重新读取最新配置；
     * 绝不接收任意 updater，避免同步边界绕过插件配置约束。
     */
    async applySyncedAgentOwner(agentId, dto) {
        const allowedFields = new Set([
            'name',
            'systemPrompt',
            'model',
            'temperature',
            'contextTokenLimit',
            'maxOutputTokens',
            'streamOutput',
        ]);
        if (!dto || typeof dto !== 'object' || Array.isArray(dto)) {
            throw new TypeError('同步 Agent Owner DTO 无效。');
        }
        const patch = {};
        for (const field of allowedFields) {
            if (dto[field] !== undefined) patch[field] = dto[field];
        }
        const updated = await this.updateAgent(agentId, config => ({
            config: { ...config, ...patch },
            result: { fields: Object.keys(patch) },
        }));
        return updated.config;
    }

    /**
     * MobileSync 专用 Agent Topic 提交。
     * 在同一个 AgentConfigManager 队列事务内按 Topic ID upsert，保留
     * 同步期间由后台 Agent/TopicSponsor 创建的其他 Topic。
     */
    async applySyncedAgentTopics(agentId, topicDtos) {
        const id = validateId(agentId, 'agentId');
        if (!Array.isArray(topicDtos)) {
            throw new TypeError('同步 Agent Topic DTO 必须是数组。');
        }
        const updated = await this.updateAgent(id, config => {
            const topics = Array.isArray(config.topics) ? [...config.topics] : [];
            const byId = new Map(topics.map(topic => [topic?.id, topic]));
            for (const dto of topicDtos) {
                if (!dto || typeof dto !== 'object' || Array.isArray(dto)
                    || dto.ownerId !== id
                    || typeof dto.id !== 'string'
                    || !dto.id.trim()
                    || typeof dto.name !== 'string'
                    || !Number.isSafeInteger(dto.createdAt)
                    || (dto.locked !== undefined && typeof dto.locked !== 'boolean')
                    || (dto.unread !== undefined && typeof dto.unread !== 'boolean')) {
                    throw new TypeError('同步 Agent Topic DTO 无效。');
                }
                const previous = byId.get(dto.id);
                const nextUnread = dto.unread ?? previous?.unread ?? false;
                const next = {
                    ...(previous || {}),
                    id: dto.id,
                    name: dto.name,
                    createdAt: dto.createdAt,
                    locked: dto.locked ?? previous?.locked ?? true,
                    unread: nextUnread,
                    creatorSource: previous?.creatorSource ?? 'ui',
                };
                if (nextUnread) {
                    next.unreadSource = previous?.unreadSource || 'sync';
                } else {
                    delete next.unreadSource;
                }
                byId.set(dto.id, next);
            }
            const nextTopics = [...byId.values()]
                .sort((left, right) => (right.createdAt || 0) - (left.createdAt || 0));
            return {
                config: { ...config, topics: nextTopics },
                result: { topicIds: topicDtos.map(dto => dto.id) },
            };
        });
        return updated.config;
    }

    async processToolCall(toolName, args = {}, executionContext = {}) {
        if (toolName === 'PromptSponsor') {
            return this.processPromptCommand(args, executionContext);
        }
        if (toolName === 'TopicSponsor') {
            return this.processTopicCommand(args, executionContext);
        }
        throw new Error(`未注册的插件委托目标: ${toolName}`);
    }

    async processPromptCommand(args = {}, executionContext = {}) {
        const command = args.command;
        this.assertCommand('prompt', command);
        const requestId = executionContext.requestId || executionContext.vcpContext?.requestId;
        const mutating = !['GetPromptMode', 'GetActivePrompt', 'GetModularBlocks', 'GetWarehouses', 'ListPresets'].includes(command);
        const execute = () => this.executePromptCommand(command, args);
        return mutating
            ? this.runIdempotent('prompt', command, requestId, execute)
            : execute();
    }

    async executePromptCommand(command, args) {
        const agentId = validateId(args.agentId, 'agentId');
        if (command === 'GetPromptMode') {
            const config = await this.readAgent(agentId);
            return {
                agentId,
                mode: config.promptMode || 'original',
                availableModes: ['original', 'modular', 'preset'],
            };
        }
        if (command === 'GetActivePrompt') {
            const config = await this.readAgent(agentId);
            const mode = config.promptMode || 'original';
            const systemPrompt = activePrompt(config, mode);
            return { agentId, mode, systemPrompt, length: systemPrompt.length };
        }
        if (command === 'ListPresets') return this.listPresets(agentId);
        if (command === 'SetPreset') {
            if (typeof args.presetPath !== 'string' || !args.presetPath.trim()) {
                throw new TypeError('presetPath 不能为空。');
            }
            const presetPath = path.resolve(args.presetPath);
            const extension = path.extname(presetPath).toLowerCase();
            if (!['.md', '.txt'].includes(extension)) {
                throw new TypeError('预设文件仅支持 .md 或 .txt。');
            }
            const stats = await fs.stat(presetPath);
            if (!stats.isFile()) throw new TypeError('presetPath 不是文件。');
            const content = await fs.readFile(presetPath, 'utf8');
            const updated = await this.updateAgent(agentId, config => {
                const next = {
                    ...config,
                    presetSystemPrompt: content,
                    selectedPreset: presetPath,
                };
                if (config.promptMode === 'preset') next.systemPrompt = content;
                return {
                    config: next,
                    result: {
                        presetPath,
                        contentLength: content.length,
                    },
                };
            });
            return updated.result;
        }

        if (command === 'GetModularBlocks' || command === 'GetWarehouses') {
            const config = await this.readAgent(agentId);
            const state = ensurePromptState(config);
            if (command === 'GetModularBlocks') {
                return {
                    blocks: state.blocks,
                    totalBlocks: state.blocks.length,
                    enabledBlocks: state.blocks.filter(block => !block.disabled).length,
                };
            }
            return {
                warehouses: Object.fromEntries(state.warehouseOrder.map(name => [
                    name,
                    { name, blocks: state.hiddenBlocks[name] || [], blockCount: (state.hiddenBlocks[name] || []).length },
                ])),
                warehouseOrder: state.warehouseOrder,
                totalWarehouses: state.warehouseOrder.length,
            };
        }

        const updated = await this.updateAgent(agentId, config => {
            if (command === 'SetPromptMode') {
                if (!['original', 'modular', 'preset'].includes(args.mode)) {
                    throw new TypeError(`未知提示词模式: ${args.mode}`);
                }
                const systemPrompt = activePrompt(config, args.mode);
                return {
                    config: { ...config, promptMode: args.mode, systemPrompt },
                    result: { mode: args.mode, systemPrompt },
                };
            }
            if (command === 'SetOriginalPrompt') {
                if (typeof args.content !== 'string') throw new TypeError('content 必须是字符串。');
                const next = { ...config, originalSystemPrompt: args.content };
                if ((config.promptMode || 'original') === 'original') next.systemPrompt = args.content;
                return { config: next, result: { length: args.content.length } };
            }
            if (command === 'SetPresetContent') {
                if (typeof args.content !== 'string') throw new TypeError('content 必须是字符串。');
                const next = { ...config, presetSystemPrompt: args.content, selectedPreset: '' };
                if (config.promptMode === 'preset') next.systemPrompt = args.content;
                return { config: next, result: { contentLength: args.content.length } };
            }

            const state = ensurePromptState(config);
            let result;
            const blockId = typeof args.blockId === 'string' ? args.blockId : '';
            const blockIndex = state.blocks.findIndex(block => block.id === blockId);

            if (command === 'AddBlock') {
                if (!['text', 'newline'].includes(args.type)) throw new TypeError('积木类型非法。');
                const block = {
                    id: `block_${crypto.randomUUID()}`,
                    type: args.type,
                    content: typeof args.content === 'string' ? args.content : '',
                    name: typeof args.name === 'string' ? args.name : '',
                    disabled: false,
                };
                if (block.type === 'text' && block.content) {
                    block.variants = [block.content];
                    block.selectedVariant = 0;
                }
                const position = Number.parseInt(args.position, 10);
                if (Number.isInteger(position) && position >= 0 && position <= state.blocks.length) {
                    state.blocks.splice(position, 0, block);
                } else {
                    state.blocks.push(block);
                }
                result = { block, totalBlocks: state.blocks.length };
            } else if (['UpdateBlock', 'DeleteBlock', 'MoveBlock', 'AddVariant', 'UpdateVariant',
                'DeleteVariant', 'SelectVariant', 'HideBlock'].includes(command)) {
                if (blockIndex < 0) throw new Error(`未找到积木: ${blockId}`);
                const block = state.blocks[blockIndex];
                if (command === 'UpdateBlock') {
                    if (args.content !== undefined) {
                        block.content = String(args.content);
                        if (Array.isArray(block.variants) && block.variants.length) {
                            block.variants[block.selectedVariant || 0] = block.content;
                        }
                    }
                    if (args.name !== undefined) block.name = String(args.name);
                    if (args.disabled !== undefined) block.disabled = args.disabled === true || args.disabled === 'true';
                    result = { block };
                } else if (command === 'DeleteBlock') {
                    result = { deletedBlock: state.blocks.splice(blockIndex, 1)[0], remainingBlocks: state.blocks.length };
                } else if (command === 'MoveBlock') {
                    const position = Number.parseInt(args.newPosition, 10);
                    if (!Number.isInteger(position) || position < 0 || position >= state.blocks.length) {
                        throw new TypeError('newPosition 非法。');
                    }
                    const [blockToMove] = state.blocks.splice(blockIndex, 1);
                    state.blocks.splice(position, 0, blockToMove);
                    result = { block: blockToMove, newPosition: position };
                } else if (command === 'AddVariant') {
                    if (block.type === 'newline') throw new Error('换行块不支持轮换内容。');
                    if (!Array.isArray(block.variants)) {
                        block.variants = [block.content || ''];
                        block.selectedVariant = 0;
                    }
                    block.variants.push(String(args.content ?? ''));
                    result = { variantIndex: block.variants.length - 1, totalVariants: block.variants.length };
                } else if (['UpdateVariant', 'DeleteVariant', 'SelectVariant'].includes(command)) {
                    const variantIndex = Number.parseInt(args.variantIndex, 10);
                    if (!Array.isArray(block.variants) || !Number.isInteger(variantIndex)
                        || variantIndex < 0 || variantIndex >= block.variants.length) {
                        throw new TypeError('variantIndex 非法。');
                    }
                    if (command === 'UpdateVariant') {
                        block.variants[variantIndex] = String(args.content ?? '');
                    } else if (command === 'DeleteVariant') {
                        if (block.variants.length <= 1) throw new Error('不能删除最后一个轮换内容。');
                        block.variants.splice(variantIndex, 1);
                        if ((block.selectedVariant || 0) >= block.variants.length) {
                            block.selectedVariant = block.variants.length - 1;
                        }
                    } else {
                        block.selectedVariant = variantIndex;
                    }
                    block.content = block.variants[block.selectedVariant || 0] ?? '';
                    result = { variantIndex, selectedVariant: block.selectedVariant || 0, content: block.content };
                } else {
                    const warehouse = validateId(args.warehouse || 'default', 'warehouse');
                    state.hiddenBlocks[warehouse] ||= [];
                    const [hiddenBlock] = state.blocks.splice(blockIndex, 1);
                    state.hiddenBlocks[warehouse].push(hiddenBlock);
                    if (!state.warehouseOrder.includes(warehouse)) state.warehouseOrder.push(warehouse);
                    result = { block: hiddenBlock, warehouse };
                }
            } else if (command === 'RestoreBlock') {
                const warehouse = validateId(args.warehouse, 'warehouse');
                const hidden = state.hiddenBlocks[warehouse];
                const hiddenIndex = Number.parseInt(args.blockIndex, 10);
                if (!Array.isArray(hidden) || !Number.isInteger(hiddenIndex)
                    || hiddenIndex < 0 || hiddenIndex >= hidden.length) {
                    throw new TypeError('仓库或 blockIndex 非法。');
                }
                const [block] = hidden.splice(hiddenIndex, 1);
                block.id = `block_${crypto.randomUUID()}`;
                const position = Number.parseInt(args.position, 10);
                if (Number.isInteger(position) && position >= 0 && position <= state.blocks.length) {
                    state.blocks.splice(position, 0, block);
                } else {
                    state.blocks.push(block);
                }
                result = { block, warehouse };
            } else if (command === 'CreateWarehouse') {
                const name = validateId(args.warehouseName, 'warehouseName');
                if (name === 'default' || state.hiddenBlocks[name]) throw new Error('仓库名称不可用。');
                state.hiddenBlocks[name] = [];
                state.warehouseOrder.push(name);
                result = { warehouseName: name };
            } else if (command === 'RenameWarehouse') {
                const oldName = validateId(args.oldName, 'oldName');
                const newName = validateId(args.newName, 'newName');
                if (oldName === 'default' || newName === 'default'
                    || !state.hiddenBlocks[oldName] || state.hiddenBlocks[newName]) {
                    throw new Error('仓库重命名参数非法。');
                }
                state.hiddenBlocks[newName] = state.hiddenBlocks[oldName];
                delete state.hiddenBlocks[oldName];
                state.warehouseOrder = state.warehouseOrder.map(name => name === oldName ? newName : name);
                result = { oldName, newName };
            } else if (command === 'DeleteWarehouse') {
                const name = validateId(args.warehouseName, 'warehouseName');
                if (name === 'default' || !state.hiddenBlocks[name]) throw new Error('仓库不可删除。');
                const deletedBlockCount = state.hiddenBlocks[name].length;
                delete state.hiddenBlocks[name];
                state.warehouseOrder = state.warehouseOrder.filter(item => item !== name);
                result = { warehouseName: name, deletedBlockCount };
            } else {
                throw new Error(`尚未实现提示词命令: ${command}`);
            }

            const nextConfig = { ...config, advancedSystemPrompt: state };
            if (config.promptMode === 'modular') nextConfig.systemPrompt = activePrompt(nextConfig, 'modular');
            return { config: nextConfig, result };
        });
        return updated.result;
    }

    async listPresets(agentId) {
        const config = await this.readAgent(agentId);
        const configured = config.presetPromptPath || './AppData/systemPromptPresets';
        const absolutePath = path.isAbsolute(configured)
            ? path.resolve(configured)
            : path.resolve(path.dirname(this.appDataRoot), configured.replace(/^\.[/\\]/, ''));
        if (!await fs.pathExists(absolutePath)) {
            return { presets: [], presetPath: absolutePath, totalPresets: 0 };
        }
        const entries = await fs.readdir(absolutePath, { withFileTypes: true });
        const presets = [];
        for (const entry of entries) {
            const extension = path.extname(entry.name).toLowerCase();
            if (!entry.isFile() || !['.md', '.txt'].includes(extension)) continue;
            const filePath = path.join(absolutePath, entry.name);
            const stats = await fs.stat(filePath);
            presets.push({
                name: path.basename(entry.name, extension),
                path: filePath,
                extension,
                size: stats.size,
                modified: stats.mtime.toISOString(),
            });
        }
        presets.sort((a, b) => new Date(b.modified) - new Date(a.modified));
        return { presets, presetPath: absolutePath, totalPresets: presets.length };
    }

    async discoverTopics(command, args) {
        const requestedType = args.target_type;
        if (requestedType !== undefined && !['agent', 'group'].includes(requestedType)) {
            throw new TypeError('target_type 必须为 agent 或 group');
        }
        const types = command === 'ListAgents' ? ['agent']
            : command === 'ListGroups' ? ['group']
                : requestedType ? [requestedType] : ['agent', 'group'];
        const owners = [];
        for (const type of types) {
            const root = type === 'agent' ? this.agentDir : path.join(this.appDataRoot, 'AgentGroups');
            let entries;
            try { entries = await fs.readdir(root, { withFileTypes: true }); }
            catch (error) { if (error.code === 'ENOENT') continue; throw error; }
            for (const entry of entries) {
                if (!entry.isDirectory()) continue;
                let config;
                try {
                    config = type === 'agent'
                        ? await this.agentConfigManager.readAgentConfig(entry.name)
                        : await fs.readJson(path.join(root, entry.name, 'config.json'));
                } catch (error) {
                    this.logger.warn?.(`[TopicSponsor] 跳过无效 ${type} ${entry.name}: ${error.message}`);
                    continue;
                }
                if (typeof config.name !== 'string' || !config.name.trim()) continue;
                owners.push({ id: entry.name, name: config.name, type, topics: config.topics });
            }
        }
        owners.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
        const identity = owner => ({ id: owner.id, name: owner.name, type: owner.type });
        if (command !== 'ListRecentTopics') {
            const items = owners.map(identity);
            return { [command === 'ListAgents' ? 'agents' : 'groups']: items, total: items.length };
        }
        const query = validateId(args.query, 'query');
        const lower = query.toLowerCase();
        const exactIds = owners.filter(owner => owner.id === query);
        const exactNames = owners.filter(owner => owner.name.toLowerCase() === lower);
        const matches = exactIds.length ? exactIds : exactNames.length ? exactNames
            : owners.filter(owner => owner.name.toLowerCase().includes(lower));
        if (!matches.length) throw new Error(`未找到 Agent 或群: ${query}`);
        if (matches.length > 1) {
            throw new Error(`名称匹配不唯一: ${query}；请使用完整名称或 ID，可用 target_type 区分类型。\n候选：\n`
                + matches.map(owner => `- ${owner.name}（${owner.type}, ID: ${owner.id}）`).join('\n'));
        }
        const owner = matches[0];
        const topics = (Array.isArray(owner.topics) ? owner.topics : [])
            .filter(topic => typeof topic?.id === 'string' && topic.id)
            .map(topic => ({
                topic_id: topic.id, title: topic.name || '',
                created_at: Number.isFinite(topic.createdAt) ? topic.createdAt : 0,
            }))
            .sort((a, b) => b.created_at - a.created_at || a.topic_id.localeCompare(b.topic_id));
        return { owner: identity(owner), topics: topics.slice(0, 5), total: topics.length, order: 'created_at_desc' };
    }
    prepareDispatchTopic({ agent, speaker, sourceId, title, key, fingerprint, flowlock }) {
        const topicId = `topic_0_${key.slice(0, 32)}`;
        const scope = { itemType: 'agent', itemId: agent.id, topicId };
        const manager = this.agentConfigManager;
        return manager.runAgentOperation(agent.id, async () => {
            const { configPath } = manager.getAgentPaths(agent.id);
            // Read the real file under the owner lock; a stale cache cannot revive a deleted Agent.
            const config = await fs.readJson(configPath);
            const topics = Array.isArray(config.topics) ? config.topics : [];
            const existing = topics.find(topic => topic.id === topicId);
            if (existing && (existing.taskDispatch?.key !== key || existing.taskDispatch?.fingerprint !== fingerprint)) {
                throw new Error('派工请求 ID 已用于不同的任务');
            }
            const historyFile = this.historyMutationQueue.getHistoryPath(agent.id, topicId);
            if (existing) {
                if (!await fs.pathExists(historyFile)) throw new Error('派工话题历史不存在，未重建');
                return { scope, topic: existing, replayed: true };
            }
            if (!await fs.pathExists(historyFile)) {
                await this.historyMutationQueue.replace(scope, []);
            } else if ((await this.historyMutationQueue.read(scope)).length !== 0) {
                throw new Error('派工话题历史已存在且不为空，未覆盖');
            }
            const timestamp = Date.now();
            const topic = {
                id: topicId, name: title, createdAt: timestamp, unread: true,
                unreadSource: 'plugin',
                creatorSource: 'plugin:TopicSponsor',
                _creator: { agentName: speaker.name, agentId: speaker.id, timestamp },
                taskDispatch: { key, fingerprint, sourceTopicId: sourceId },
                ...(flowlock ? { flowlockRequest: {
                    requestId: `dispatch_${key}`, requestedByAgentId: agent.id, createdAt: timestamp,
                    heartbeatSeconds: 5, prompt: '', status: 'pending', idleOnly: true,
                    initialMessageId: `msg_${key.slice(0, 32)}`,
                } } : {}),
            };
            await manager.writeAgentConfig(agent.id, { ...config, topics: [topic, ...topics] }, { requireExisting: true });
            return { scope, topic };
        });
    }
    async processTopicCommand(args = {}, executionContext = {}) {
        const command = args.command || args.tool_name;
        if (command === 'ReadTopicContent') throw new Error('历史读取已迁移至 TopicMemo.GetTopicContent');
        if (command === 'ListUnlockedTopics' || command === 'ReadUnlockedTopics') {
            throw new Error('手动话题锁已退役；请使用 TopicMemo.ListTopics 发现话题，并按 ID 点读所需正文');
        }
        if (['RegisterVirtualTopic','ListVirtualTopics','ReadInbox','AckInbox','UnregisterVirtualTopic'].includes(command)) {
            return require('./virtualTopics').control({ ...args, command });
        }
        this.assertCommand('topic', command);
        if (command === 'InviteGuest') {
            if (!this.guestInviteCoordinator) throw new Error('当前宿主未接通访客邀请协调器');
            return this.guestInviteCoordinator.stageInvite({ args, executionContext });
        }
        if (command === 'ReplyToTopic' && args.mode === 'new_topic') {
            if (!this.topicDelivery) throw new Error('当前宿主未接通新话题派工');
            return this.topicDelivery(args, executionContext);
        }
        const requestId = executionContext.requestId || executionContext.vcpContext?.requestId;
        const mutating = ['CreateTopic', 'CreateFlowlockTopic', 'ReplyToTopic'].includes(command);
        const execute = () => command === 'ReplyToTopic' && this.topicDelivery
            ? this.topicDelivery(args, executionContext)
            : this.executeTopicCommand(command, args, requestId);
        return mutating
            ? this.runIdempotent('topic', command, requestId, execute)
            : execute();
    }

    async executeTopicCommand(command, args, requestId) {
        if (['ListAgents', 'ListGroups', 'ListRecentTopics'].includes(command)) {
            return this.discoverTopics(command, args);
        }

        if (command === 'CreateTopic' || command === 'CreateFlowlockTopic') {
            const agent = await this.findAgent(args.maid);
            if (typeof args.topic_name !== 'string' || !args.topic_name.trim()) {
                throw new TypeError('topic_name 不能为空。');
            }
            if (typeof args.initial_message !== 'string' || !args.initial_message) {
                throw new TypeError('initial_message 不能为空。');
            }
            const timestamp = Date.now();
            const topicId = `topic_${timestamp}_${crypto.randomUUID()}`;
            const flowlockRequest = command === 'CreateFlowlockTopic'
                ? {
                    requestId: requestId || crypto.randomUUID(),
                    requestedByAgentId: agent.id,
                    createdAt: timestamp,
                    heartbeatSeconds: Math.max(1, Math.min(86400, Number.parseInt(args.flowlock_heartbeat, 10) || 5)),
                    prompt: typeof args.flowlock_prompt === 'string' ? args.flowlock_prompt.trim() : '',
                    status: 'pending',
                }
                : null;
            const topic = {
                id: topicId,
                name: args.topic_name.trim(),
                createdAt: timestamp,

                unread: true,
                unreadSource: 'plugin',
                creatorSource: 'plugin:TopicSponsor',
                _creator: { agentName: agent.name, agentId: agent.id, timestamp },
                ...(flowlockRequest ? { flowlockRequest } : {}),
            };
            const initialMessage = pluginMessage(agent, args.initial_message, agent.name, {
                topicCreator: agent.name,
                creatorAgentId: agent.id,
                // CreateFlowlockTopic 创建后会立即以 [系统提示:] 心流唤醒，首条留言即为本轮真实意图。
                ...(flowlockRequest ? { isPluginIntent: true } : {}),
            });
            await this.historyMutationQueue.replace(
                { itemId: agent.id, itemType: 'agent', topicId },
                [initialMessage]
            );
            try {
                const updated = await this.updateAgent(agent.id, config => ({
                    config: {
                        ...config,
                        topics: [topic, ...(Array.isArray(config.topics) ? config.topics : [])],
                        ...(flowlockRequest ? {} : { current_topic_id: topicId }),
                    },
                    result: null,
                }));
                return {
                    message: `成功创建了新的${flowlockRequest ? ' Flowlock' : ''}话题：${topic.name}`,
                    topic_id: topicId,
                    topic_name: topic.name,
                    agent_name: agent.name,
                    agent_id: agent.id,
                    initial_message: args.initial_message,
                    ...(flowlockRequest ? {
                        request_id: flowlockRequest.requestId,
                        flowlock_status: flowlockRequest.status,
                        heartbeat_seconds: flowlockRequest.heartbeatSeconds,
                    } : {}),
                    topics: updated.config.topics,
                };
            } catch (error) {
                await fs.remove(path.dirname(this.historyMutationQueue.getHistoryPath(agent.id, topicId))).catch(() => {});
                throw error;
            }
        }

        const requireTopicId = ['ReplyToTopic', 'CheckTopicOwnership'].includes(command);
        const { owner: agent, selectedTopic, topicId } = await this.resolveTopicTarget(args, { requireTopicId });
        const topics = Array.isArray(agent.topics) ? agent.topics : [];
        const scopeType = agent.type === 'group' ? 'group' : 'agent';

        if (command === 'ReplyToTopic') {
            const topic = selectedTopic || topics.find(item => item.id === topicId);
            if (!topic) throw new Error(`话题 ${topicId} 不存在。`);
            if (typeof args.message !== 'string' || !args.message) throw new TypeError('message 不能为空。');
            if (typeof args.sender_name !== 'string' || !args.sender_name.trim()) {
                throw new TypeError('sender_name 不能为空。');
            }
            const rawSenderName = args.sender_name.trim();
            let senderAgent = null;
            if (rawSenderName !== agent.name) {
                try {
                    senderAgent = await this.findAgent(rawSenderName);
                } catch {
                    // 若 sender_name 是外部未注册角色，保持 null 并优雅回退
                }
            }

            // 遵循前端既有的群聊多Agent规范: [xxx的发言]:
            const formattedMessage = rawSenderName !== agent.name && !args.message.startsWith(`[${rawSenderName}的发言]`)
                ? `[${rawSenderName}的发言]:\n${args.message}`
                : args.message;

            const message = pluginMessage(agent, formattedMessage, rawSenderName, {
                isPluginReply: true,
                originalSender: rawSenderName,
                targetAgent: agent.name,
            }, senderAgent);

            await this.historyMutationQueue.mutate(
                { itemId: agent.id, itemType: scopeType, topicId },
                history => [...history, message]
            );
            return {
                message: `成功在 ${agent.name} 的话题「${topic.name}」中添加回复。`,
                topic_id: topicId,
                topic_name: topic.name,
                sender: message.name,
                message_id: message.id,
                timestamp: message.timestamp,
                agent_name: agent.name,
                agent_id: agent.id,
                owner_type: scopeType,
            };
        }

        if (command === 'CheckNewTopics') {
            const days = Math.max(0, Number(args.days) || 3);
            const cutoff = Date.now() - days * 86400000;
            const matched = topics.filter(topic => topic.createdAt > cutoff);
            return {
                agent_name: agent.name,
                agent_id: agent.id,
                owner_type: scopeType,
                has_new_topics: matched.length > 0,
                new_topics_count: matched.length,
                topics: matched.map(topic => ({
                    topic_id: topic.id,
                    topic_name: topic.name,
                    created_at: topic.createdAt,
                    age_hours: (Date.now() - topic.createdAt) / 3600000,
                })),
            };
        }

        if (topicId && !selectedTopic) throw new Error(`话题 ${topicId} 不存在。`);

        if (command === 'CheckTopicOwnership') {
            let creatorName = selectedTopic?._creator?.agentName || 'unknown';
            if (creatorName === 'unknown') {
                const history = await this.historyMutationQueue.read(
                    { itemId: agent.id, itemType: scopeType, topicId }
                );
                creatorName = history[0]?._metadata?.topicSponsor
                    || history[0]?._metadata?.topicCreator
                    || history[0]?._metadata?.speaker_name
                    || history[0]?.name
                    || 'unknown';
            }
            return {
                is_owner: creatorName === args.caller_name,
                creator_name: creatorName,
                topic_name: selectedTopic.name,
                owner_type: scopeType,
            };
        }

        const details = [];
        for (const topic of topics.filter(item => item.unread === true)) {
            const history = await this.historyMutationQueue.read(
                { itemId: agent.id, itemType: scopeType, topicId: topic.id }
            );
            details.push({
                topic_id: topic.id,
                topic_name: topic.name,
                unread: true,
                created_at: topic.createdAt,
                message_count: history.length,
                last_message_time: history.at(-1)?.timestamp || topic.createdAt,
            });
        }
        return {
            agent_name: agent.name,
            agent_id: agent.id,
            owner_type: scopeType,
            has_unread: details.length > 0,
            unread_topics: details,
        };
    }
}

module.exports = {
    PluginAgentOperationService,
    PROMPT_COMMANDS,
    TOPIC_COMMANDS,
    activePrompt,
    createGuestInviteCoordinator,
};