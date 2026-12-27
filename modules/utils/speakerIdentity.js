'use strict';

const fs = require('fs-extra');
const path = require('path');
const { pathToFileURL } = require('url');
const { validateSegment } = require('../services/historyMutationQueue');

const AVATAR_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];
const DEFAULT_USER_AVATAR = '../assets/default_user_avatar.png';
const DEFAULT_AGENT_AVATAR = '../assets/default_avatar.png';

function safeValidateSegment(value) {
    try {
        return validateSegment(value);
    } catch {
        return null;
    }
}

async function filePathToVersionedUrl(filePath) {
    try {
        if (!filePath) return null;
        const stat = await fs.stat(filePath).catch(() => null);
        if (!stat || !stat.isFile()) return null;
        const url = pathToFileURL(filePath).href;
        const version = Number.isFinite(stat.mtimeMs) ? Math.round(stat.mtimeMs) : null;
        return version === null ? url : `${url}?v=${version}`;
    } catch {
        return null;
    }
}

// Align with agentHandlers.js:27-42 / groupChatHandlers.js:30-45
async function findAvatarUrl(agentDir) {
    if (!agentDir) return null;
    for (const ext of AVATAR_EXTENSIONS) {
        const avatarPath = path.join(agentDir, `avatar${ext}`);
        const url = await filePathToVersionedUrl(avatarPath);
        if (url) return url;
    }
    return null;
}

async function readAgentMeta(agentId, deps) {
    const { AGENT_DIR, agentConfigManager } = deps;
    if (!AGENT_DIR || !agentId) return { name: null, avatarUrl: null };
    const agentDir = path.join(AGENT_DIR, agentId);
    const configPath = typeof agentConfigManager?.getAgentPaths === 'function'
        ? agentConfigManager.getAgentPaths(agentId).configPath
        : path.join(agentDir, 'config.json');

    let name = null;
    try {
        // Pre-check pathExists to avoid readAgentConfig's 800ms ENOENT retry backoff
        if (typeof agentConfigManager?.readAgentConfig === 'function' && await fs.pathExists(configPath)) {
            const cfg = await agentConfigManager.readAgentConfig(agentId);
            if (typeof cfg?.name === 'string' && cfg.name.trim()) {
                name = cfg.name.trim();
            }
        }
    } catch {
        // Fallback handled by caller
    }

    const avatarUrl = await findAvatarUrl(agentDir);
    return { name, avatarUrl };
}

async function readGroupMemberSet(groupId, appDataRoot) {
    const safeGroupId = safeValidateSegment(groupId);
    if (!safeGroupId || !appDataRoot) return new Set();
    const configPath = path.join(appDataRoot, 'AgentGroups', safeGroupId, 'config.json');
    try {
        if (!await fs.pathExists(configPath)) return new Set();
        const groupConfig = await fs.readJson(configPath);
        if (!Array.isArray(groupConfig?.members)) return new Set();
        return new Set(groupConfig.members.filter(m => typeof m === 'string' && m.length > 0));
    } catch {
        return new Set();
    }
}

/**
 * Resolve display identity (id, name, avatarUrl) for a message entry.
 * Returns no `isGroup` field per slimmed FloorDTO contract.
 */
async function resolveSpeakerIdentity(entry, scope, deps = {}) {
    const role = entry?.role;

    if (role === 'user') {
        let userName = '用户';
        if (typeof deps.settingsManager?.readSettings === 'function') {
            try {
                const settings = await deps.settingsManager.readSettings();
                if (typeof settings?.userName === 'string' && settings.userName.trim()) {
                    userName = settings.userName.trim();
                }
            } catch {
                // Keep default '用户'
            }
        }

        const legacyAvatarPath = deps.APP_DATA_ROOT_IN_PROJECT
            ? path.join(deps.APP_DATA_ROOT_IN_PROJECT, 'user_avatar.png')
            : null;
        const avatarCandidates = [deps.USER_AVATAR_FILE, legacyAvatarPath].filter(Boolean);
        let avatarUrl = null;
        for (const candidate of avatarCandidates) {
            avatarUrl = await filePathToVersionedUrl(candidate);
            if (avatarUrl) break;
        }
        return {
            id: 'user',
            name: userName,
            avatarUrl: avatarUrl || DEFAULT_USER_AVATAR,
        };
    }

    if (role === 'assistant') {
        const entryName = typeof entry?.name === 'string' && entry.name.trim() ? entry.name.trim() : null;
        const entryAgentId = typeof entry?.agentId === 'string' && entry.agentId.trim() ? entry.agentId.trim() : null;

        if (scope?.itemType === 'group') {
            const members = await readGroupMemberSet(scope.itemId, deps.APP_DATA_ROOT_IN_PROJECT);
            const safeMemberId = safeValidateSegment(entryAgentId);
            if (!safeMemberId || !members.has(safeMemberId)) {
                // Departed/invalid group member: never probe non-member directories
                return {
                    id: entryAgentId || null,
                    name: entryName || entryAgentId || '助手',
                    avatarUrl: DEFAULT_AGENT_AVATAR,
                };
            }
            const meta = await readAgentMeta(safeMemberId, deps);
            return {
                id: safeMemberId,
                name: meta.name || entryName || safeMemberId || '助手',
                avatarUrl: meta.avatarUrl || DEFAULT_AGENT_AVATAR,
            };
        }

        // Single chat / side chat: lock primary key to scope.itemId (never spoof entry.agentId)
        const safeItemId = safeValidateSegment(scope?.itemId);
        if (!safeItemId) {
            return {
                id: entryAgentId || null,
                name: entryName || entryAgentId || '助手',
                avatarUrl: DEFAULT_AGENT_AVATAR,
            };
        }
        const meta = await readAgentMeta(safeItemId, deps);
        return {
            id: safeItemId,
            name: meta.name || entryName || entryAgentId || safeItemId || '助手',
            avatarUrl: meta.avatarUrl || DEFAULT_AGENT_AVATAR,
        };
    }

    const sysName = typeof entry?.name === 'string' && entry.name.trim() ? entry.name.trim() : '系统';
    return {
        id: null,
        name: sysName,
        avatarUrl: DEFAULT_AGENT_AVATAR,
    };
}

module.exports = {
    resolveSpeakerIdentity,
    findAvatarUrl,
    DEFAULT_USER_AVATAR,
    DEFAULT_AGENT_AVATAR,
};
