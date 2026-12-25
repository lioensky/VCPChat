'use strict';

// 旧版本的单聊排队记在主进程的日志里（TopicMessageQueue/pending.json）。单聊的排队现在归聊天核心，
// 启动时把留下的交给它：按话题各交一次，核心按消息标识认，重复交不会多出一份。

const PAUSED = '旧版本留下的排队，等待继续';
const keyOf = scope => `${scope.itemId}/${scope.topicId}`;

/**
 * @param {object} options
 * @param {Array} options.entries 旧排队项：{ entryId, scope, message, state, triggerPolicy, invitePrompt }
 * @param {(name: string, body: object) => Promise<object>} options.command chatCoreHost.command
 * @param {(entryIds: string[]) => Promise<unknown>} options.forget 从日志里去掉已接收的
 * @returns {Promise<{ imported: number, kept: number }>} kept 是没交成、仍留在日志里的条数
 */
async function importLegacyAgentQueue({ entries, command, forget }) {
    const topics = new Map();
    for (const entry of entries || []) {
        if (!entry?.scope?.itemId || !entry.scope.topicId || !entry.message?.id) continue;
        const key = keyOf(entry.scope);
        if (!topics.has(key)) topics.set(key, { scope: entry.scope, items: [] });
        topics.get(key).items.push(entry);
    }
    let imported = 0;
    let kept = 0;
    for (const { scope, items } of topics.values()) {
        const returned = items.filter(entry => entry.state === 'returned');
        const queue = items.filter(entry => entry.state !== 'returned');
        const result = await command('import', {
            topic: { ownerType: 'agent', ownerId: scope.itemId, topicId: scope.topicId },
            queue: queue.map(entry => ({
                message: entry.message,
                trigger: entry.triggerPolicy === 'reply' ? 'reply' : 'none',
                ...(entry.invitePrompt ? { prompt: String(entry.invitePrompt) } : {}),
            })),
            returned: returned.map(entry => ({ message: entry.message })),
            // 隔了一次升级才轮到它们：先停着，等用户继续。
            ...(queue.length ? { paused: PAUSED } : {}),
        });
        // 话题已经不在了：留着也无处可交。
        if (result?.success || result?.code === 'NOT_FOUND') {
            await forget(items.map(entry => entry.entryId));
            imported += result.success ? items.length : 0;
        } else kept += items.length;
    }
    return { imported, kept };
}

module.exports = { importLegacyAgentQueue };
