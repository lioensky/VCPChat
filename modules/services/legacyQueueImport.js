'use strict';

// 旧版本的排队记在主进程的日志里（TopicMessageQueue/pending.json）。单聊与群聊的排队现在都归聊天核心，
// 启动时把留下的交给它：按话题各交一次，核心按消息标识认（已在历史里的不再接收），重复交不会多出一份。
// 交成的才从日志去掉；没交成的留着，下次启动再交。

const PAUSED = '旧版本留下的排队，等待继续';
const kindOf = scope => (scope.itemType === 'group' ? 'group' : 'agent');
const keyOf = scope => `${kindOf(scope)}:${scope.itemId}/${scope.topicId}`;

/**
 * @param {object} options
 * @param {{ loadState: () => Promise<{ entries: Array }>, save: (entries: Array) => Promise<void> }} options.store
 *   旧日志（topicMessageAdmissionStore）。条目：{ entryId, scope, message, state, triggerPolicy, invitePrompt, kind }
 * @param {(name: string, body: object) => Promise<object>} options.command chatCoreHost.command
 * @returns {Promise<{ imported: number, kept: number }>} kept 是没交成、仍留在日志里的条数
 */
async function importLegacyQueue({ store, command }) {
    const { entries } = await store.loadState();
    if (!entries.length) return { imported: 0, kept: 0 };
    const topics = new Map();
    for (const entry of entries) {
        // 占用诊断不是消息；残缺的条目无处可交。
        if (entry?.kind === 'lease-diagnostic' || !entry?.scope?.itemId || !entry.scope.topicId || !entry.message?.id) continue;
        const key = keyOf(entry.scope);
        if (!topics.has(key)) topics.set(key, { scope: entry.scope, items: [] });
        topics.get(key).items.push(entry);
    }
    let imported = 0;
    const kept = [];
    for (const { scope, items } of topics.values()) {
        const group = kindOf(scope) === 'group';
        const returned = items.filter(entry => entry.state === 'returned');
        const queue = items.filter(entry => entry.state !== 'returned');
        const result = await command('import', {
            topic: { ownerType: kindOf(scope), ownerId: scope.itemId, topicId: scope.topicId },
            queue: queue.map(entry => ({
                message: entry.message,
                trigger: entry.triggerPolicy === 'reply' ? 'reply' : 'none',
                // 群聊的邀请指令取群配置，不随消息带。
                ...(entry.invitePrompt && !group ? { prompt: String(entry.invitePrompt) } : {}),
            })),
            returned: returned.map(entry => ({ message: entry.message })),
            // 隔了一次升级才轮到它们：先停着，等用户继续。
            ...(queue.length ? { paused: PAUSED } : {}),
        });
        // 话题已经不在了：留着也无处可交。
        if (result?.success) imported += items.length;
        else if (result?.code !== 'NOT_FOUND') kept.push(...items);
    }
    await store.save(kept);
    return { imported, kept: kept.length };
}

module.exports = { importLegacyQueue };
