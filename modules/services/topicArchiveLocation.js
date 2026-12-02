'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { conversationKey } = require('./historyMutationQueue');

function topicPaths(userDataDir, scope) {
    conversationKey({ ...scope, itemType: scope?.itemType ?? '' });
    if (typeof userDataDir !== 'string' || !userDataDir) throw new TypeError('缺少历史根目录');
    if (scope.topicId.startsWith('sidechat_')) throw new Error('旁聊不属于归档范围');
    const owner = path.resolve(userDataDir, scope.itemId);
    return {
        active: path.join(owner, 'topics', scope.topicId),
        archive: path.join(owner, 'archived-topics', scope.topicId),
    };
}

function archiveError(code, message) {
    return Object.assign(new Error(message), { code });
}

async function directoryExists(dir) {
    try {
        const entry = await fs.lstat(dir);
        if (!entry.isDirectory() || entry.isSymbolicLink()) {
            throw archiveError('TOPIC_LOCATION_CONFLICT', '话题位置不是普通目录');
        }
        return true;
    } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
    }
}

async function locateTopic({ userDataDir, scope, config, intent = 'read' }) {
    if (!['read', 'write'].includes(intent)) throw new TypeError('未知的话题访问意图');
    const dirs = topicPaths(userDataDir, scope);
    if (!Array.isArray(config?.topics) || (config.archivedTopics != null && !Array.isArray(config.archivedTopics))) {
        throw new TypeError('无效的话题目录索引');
    }
    if (scope.itemType === 'group' && config.mode === 'game') throw new Error('游戏话题不属于归档范围');
    const active = config.topics.filter(row => row?.id === scope.topicId);
    const archive = (config.archivedTopics ?? []).filter(row => row?.id === scope.topicId);
    const [hasActive, hasArchive] = await Promise.all([directoryExists(dirs.active), directoryExists(dirs.archive)]);
    if (active.length + archive.length > 1 || (hasActive && hasArchive)
        || (active.length && hasArchive) || (archive.length && hasActive)) {
        throw archiveError('TOPIC_LOCATION_CONFLICT', '话题索引或物理位置冲突，需先恢复事务');
    }
    // An orphan archive is never a new topic. Refuse writes even before its index is repaired.
    if (intent === 'write' && (archive.length || hasArchive)) {
        throw archiveError('TOPIC_ARCHIVED', '话题已归档；请先在桌面恢复');
    }
    if (!active.length && !archive.length) {
        if (hasActive || hasArchive) throw archiveError('TOPIC_LOCATION_CONFLICT', '话题目录未登记，需先核对归属');
        throw archiveError('TOPIC_NOT_FOUND', '目标话题不存在');
    }
    const location = archive.length ? 'archive' : 'active';
    if (location === 'archive' && !hasArchive) throw archiveError('TOPIC_LOCATION_CONFLICT', '归档目录缺失，需先恢复事务');
    return { location, topic: (archive.length ? archive : active)[0], historyPath: path.join(dirs[location], 'history.json') };
}

module.exports = { locateTopic, topicPaths };
