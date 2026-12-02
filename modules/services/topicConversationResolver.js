'use strict';

const fs = require('fs-extra');
const path = require('path');
const { conversationKey } = require('./historyMutationQueue');
const { locateTopic } = require('./topicArchiveLocation');

function createTopicConversationResolver({ agentDir, groupDir, userDataDir }) {
    const roots = { agent: agentDir, group: groupDir };

    async function validate(scope, { intent = 'write' } = {}) {
        conversationKey({ ...scope, itemType: scope?.itemType ?? '' });
        const config = await fs.readJson(path.join(roots[scope.itemType], scope.itemId, 'config.json'));
        const opposite = scope.itemType === 'agent' ? 'group' : 'agent';
        try {
            await fs.lstat(path.join(roots[opposite], scope.itemId, 'config.json'));
            throw Object.assign(new Error('单聊与群聊的历史路径归属冲突'), { code: 'TOPIC_LOCATION_CONFLICT' });
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (scope.itemType === 'group' && config.mode === 'game') {
            throw new Error('游戏话题必须通过游戏专属入口操作');
        }
        // Keep side chats on their existing active-only path.
        const location = scope.topicId.startsWith('sidechat_') ? null : await locateTopic({ userDataDir, scope, config, intent });
        const topic = location ? location.topic : config.topics?.find(item => item.id === scope.topicId);
        if (!topic) throw new Error('目标话题不存在');
        const history = location?.historyPath ?? path.join(userDataDir, scope.itemId, 'topics', scope.topicId, 'history.json');
        if (!await fs.pathExists(history)) throw new Error('目标话题历史不存在');
        return { scope: structuredClone(scope), config, topic, location: location?.location ?? 'active', historyPath: history };
    }

    async function resolve({ topicId, itemId, itemType } = {}, options) {
        // Reuse path validation even when ownership has not yet been resolved.
        conversationKey({ itemId: itemId || 'lookup', itemType: itemType || 'agent', topicId });
        if (itemId) {
            if (!itemType) throw new TypeError('指定归属ID时必须提供itemType');
            return validate({ itemId, itemType, topicId }, options);
        }
        const matches = [];
        for (const type of itemType ? [itemType] : ['agent', 'group']) {
            let folders;
            try { folders = await fs.readdir(roots[type], { withFileTypes: true }); }
            catch (error) { if (error.code === 'ENOENT') continue; throw error; }
            for (const folder of folders) {
                if (!folder.isDirectory()) continue;
                let config;
                try { config = await fs.readJson(path.join(roots[type], folder.name, 'config.json')); }
                catch (error) { if (error.code === 'ENOENT') continue; throw error; }
                if (config.topics?.some(topic => topic.id === topicId) || config.archivedTopics?.some(topic => topic.id === topicId)) {
                    matches.push({ itemId: folder.name, itemType: type, topicId });
                }
            }
        }
        if (!matches.length) throw new Error(`未找到话题: ${topicId}`);
        if (matches.length !== 1) throw new Error(`话题ID归属不唯一: ${topicId}；请指定目标类型和归属ID`);
        return validate(matches[0], options);
    }

    return { validate, resolve };
}

module.exports = { createTopicConversationResolver };