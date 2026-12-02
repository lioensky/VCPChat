'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { replaceFile } = require('../utils/atomicReplace');
const { createTopicArchiveTransaction } = require('./topicArchiveTransaction');
const { conversationKey } = require('./historyMutationQueue');

async function optional(read) {
    try { return await read(); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
const conflict = message => Object.assign(new Error(message), { code: 'TOPIC_LOCATION_CONFLICT' });

function createTopicArchiveHost({ agentDir, groupDir, agentConfigManager, runGroupConfigOperation,
    historyQueue, admission, withExclusiveSync, now }) {
    if (![agentConfigManager?.runAgentOperation, agentConfigManager?.writeAgentConfig, runGroupConfigOperation,
        historyQueue?.runOwner, admission?.withIdleTopic, withExclusiveSync].every(fn => typeof fn === 'function')) {
        throw new TypeError('缺少归档宿主依赖');
    }
    const roots = { agent: agentDir, group: groupDir };
    const userDataDir = historyQueue.userDataDir;
    const withOwnerConfig = (scope, operation) => {
        const { itemType, itemId } = scope;
        const agent = itemType === 'agent';
        const run = agent ? agentConfigManager.runAgentOperation.bind(agentConfigManager) : runGroupConfigOperation;
        return run(itemId, async () => {
            const dir = path.join(roots[itemType], itemId);
            const file = path.join(dir, 'config.json');
            const opposite = path.join(roots[agent ? 'group' : 'agent'], itemId, 'config.json');
            if (await optional(() => fs.lstat(opposite))) throw conflict('单聊与群聊的历史路径归属冲突');
            if (!(await fs.lstat(dir)).isDirectory() || !(await fs.lstat(file)).isFile()) throw conflict('归属配置位置无效');
            const config = JSON.parse(await fs.readFile(file, 'utf8'));
            return operation(config, async patch => {
                const next = { ...config, ...patch };
                if (agent) await agentConfigManager.writeAgentConfig(itemId, next, { requireExisting: true });
                else await replaceFile(file, `${JSON.stringify(next, null, 2)}\n`);
            });
        });
    };
    const transaction = createTopicArchiveTransaction({ userDataDir, withOwnerConfig, now,
        runHistoryOwner: (id, operation) => historyQueue.runOwner(id, operation),
        cleanupPurged: async ({ itemType, itemId, topicId }) => {
            const { clearTrajectoryOf } = require('../modelTrajectory');
            await clearTrajectoryOf({ [itemType === 'agent' ? 'agentId' : 'groupId']: itemId, topicId }, { strict: true });
            if (itemType === 'agent') await require('../ipc/sideChatHandlers').removeSideChatChildrenOfParent({
                USER_DATA_DIR: userDataDir, agentId: itemId, parentTopicId: topicId, strict: true,
            });
        },
        withArchiveGate: (scope, operation) => withExclusiveSync(scope, () => admission.withIdleTopic(scope, operation)),
    });
    async function recoverPending() {
        const recovered = [];
        const failures = [];
        const list = dir => optional(() => fs.readdir(dir, { withFileTypes: true }));
        for (const owner of await list(userDataDir) ?? []) {
            if (!owner.isDirectory()) continue;
            const journalDir = path.join(userDataDir, owner.name, 'topic-archive-intents');
            try {
                const stat = await optional(() => fs.lstat(journalDir));
                if (!stat) continue;
                if (!stat.isDirectory()) throw conflict('归档意图目录位置无效');
                for (const entry of await list(journalDir) ?? []) {
                    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
                    const itemId = owner.name;
                    const topicId = entry.name.slice(0, -5);
                    try {
                        const saved = JSON.parse(await fs.readFile(path.join(journalDir, entry.name), 'utf8'));
                        const scope = { itemId, topicId, itemType: saved?.scope?.itemType ?? '' };
                        conversationKey(scope);
                        if (saved?.scope?.itemId !== itemId || saved.scope.topicId !== topicId) throw conflict('意图与话题路径不符');
                        const result = await transaction.recover(scope);
                        if (result) recovered.push({ ...scope, ...result });
                    } catch (error) { failures.push({ itemId, topicId, code: error.code, error: error.message }); }
                }
            } catch (error) { failures.push({ itemId: owner.name, code: error.code, error: error.message }); }
        }
        return { recovered, failures };
    }
    return { move: transaction.move, recoverPending };
}

module.exports = { createTopicArchiveHost };
