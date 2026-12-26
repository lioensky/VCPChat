'use strict';

// 保存单聊话题的标题。窗口里的改名（IPC）与主进程的自动命名（topicAutoTitle）共用。
const fs = require('fs-extra');
const { isUntitled: isUntitledTopicTitle } = require('../shared/topicTitleInput');

function createAgentTopicTitleSaver({ agentConfigManager, pathExists = target => fs.pathExists(target) }) {
    /** options.onlyIfDefault：只在标题仍是默认名时才写，否则返回 { skipped: true }。 */
    return async function saveAgentTopicTitle(agentId, topicId, newTitle, options = {}) {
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
                    if (!await pathExists(configPath)) {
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
    };
}

module.exports = { createAgentTopicTitleSaver };
