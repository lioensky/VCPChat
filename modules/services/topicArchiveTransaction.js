'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { replaceFile } = require('../utils/atomicReplace');
const { topicPaths } = require('./topicArchiveLocation');

const fault = (code, message) => Object.assign(new Error(message), { code });
const conflict = message => fault('TOPIC_LOCATION_CONFLICT', message);
const fields = { active: 'topics', archive: 'archivedTopics' };
const actions = { archive: ['active', 'archive'], restore: ['archive', 'active'] };

async function entryKind(file, kind) {
    const stat = await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!stat) return false;
    if (stat.isSymbolicLink() || !stat[kind]()) throw conflict('归档路径不是普通文件或目录');
    return true;
}

function indexState(config, id) {
    if (config?.mode === 'game' || !Array.isArray(config?.topics)
        || (config.archivedTopics != null && !Array.isArray(config.archivedTopics))) throw conflict('无效的归属话题索引');
    const active = config.topics.filter(row => row?.id === id);
    const archive = (config.archivedTopics ?? []).filter(row => row?.id === id);
    if (active.length + archive.length !== 1) throw conflict('话题索引不存在或登记重复');
    return active.length ? { location: 'active', row: active[0] } : { location: 'archive', row: archive[0] };
}

function patchFor(config, current, intent) {
    const { topicId } = intent.scope;
    const opposite = (config[fields[intent.to]] ?? []).slice();
    let topic;
    if (intent.to === 'archive') {
        topic = { ...current.row, archivedAt: intent.time, archiveNeighbors: intent.neighbors, archiveTransitionId: intent.id };
        opposite.unshift(topic);
    } else {
        topic = { ...current.row, archiveTransitionId: intent.id };
        delete topic.archivedAt;
        delete topic.archiveNeighbors;
        const before = typeof intent.neighbors.next === 'string' ? opposite.findIndex(row => row?.id === intent.neighbors.next) : -1;
        const after = typeof intent.neighbors.previous === 'string' ? opposite.findIndex(row => row?.id === intent.neighbors.previous) : -1;
        opposite.splice(before !== -1 ? before : after !== -1 ? after + 1 : opposite.length, 0, topic);
    }
    const patch = { [fields[intent.from]]: config[fields[intent.from]].filter(row => row?.id !== topicId), [fields[intent.to]]: opposite };
    patch.topicLibraryIntentionalEmpty = !patch.topics.some(row => typeof row?.id === 'string' && !row.id.startsWith('sidechat_'));
    return patch;
}

// Lock order: coordination/admission, owner config, history-owner barrier.
// The gate must exclude incompatible external writers and generation, and commit
// must atomically replace the config while its owner lock is held.
function createTopicArchiveTransaction({ userDataDir, withOwnerConfig, runHistoryOwner, withArchiveGate, cleanupPurged = async () => {}, now = Date.now }) {
    if (![withOwnerConfig, runHistoryOwner, withArchiveGate].every(fn => typeof fn === 'function')) {
        throw new TypeError('归档事务缺少配置锁、历史屏障或同步门禁');
    }
    async function transition(input, action, recover = false) {
        const scope = { itemType: input?.itemType, itemId: input?.itemId, topicId: input?.topicId };
        const dirs = topicPaths(userDataDir, scope);
        if (!recover && action !== 'purge' && !Object.hasOwn(actions, action)) throw new TypeError('未知的归档操作');
        const ownerDir = path.dirname(path.dirname(dirs.active));
        const journalDir = path.join(ownerDir, 'topic-archive-intents');
        const journal = path.join(journalDir, `${scope.topicId}.json`);
        return withArchiveGate(scope, () => withOwnerConfig(scope, (config, commit) => runHistoryOwner(scope.itemId, async () => {
            if (!await entryKind(ownerDir, 'isDirectory')) throw conflict('话题归属目录不存在');
            for (const dir of [path.dirname(dirs.active), path.dirname(dirs.archive), journalDir]) await entryKind(dir, 'isDirectory');
            const saved = await entryKind(journal, 'isFile');
            if (recover && !saved) return null;
            if (!recover && saved) throw fault('TOPIC_ARCHIVE_PENDING', '该话题存在未完成的归档事务');
            const previousIntent = recover ? JSON.parse(await fs.readFile(journal, 'utf8')) : null;
            if (action === 'purge' || previousIntent?.action === 'purge') {
                return purgeLocked({ scope, dirs, ownerDir, journalDir, journal, config, commit, previousIntent });
            }
            const current = indexState(config, scope.topicId);
            let intent;
            if (recover) {
                intent = previousIntent;
                const pair = Object.hasOwn(actions, intent?.action) ? actions[intent.action] : null;
                if (intent?.version !== 1 || !pair || pair[0] !== intent.from || pair[1] !== intent.to
                    || typeof intent.id !== 'string' || !intent.id || !Number.isFinite(intent.time) || !intent.neighbors
                    || Object.keys(scope).some(key => intent.scope?.[key] !== scope[key])) throw conflict('归档事务记录无效');
            } else {
                const [from, to] = actions[action];
                if (current.location !== from) throw conflict('话题已移动，请刷新后重试');
                const active = config.topics.filter(row => typeof row?.id === 'string' && !row.id.startsWith('sidechat_'));
                const position = from === 'active' ? active.findIndex(row => row.id === scope.topicId) : -1;
                const neighbors = from === 'active' ? { previous: active[position - 1]?.id, next: active[position + 1]?.id }
                    : { previous: current.row.archiveNeighbors?.previous, next: current.row.archiveNeighbors?.next };
                intent = { version: 1, id: randomUUID(), action, scope, from, to, time: now(), neighbors };
            }
            const source = dirs[intent.from];
            const target = dirs[intent.to];
            const [hasSource, hasTarget] = await Promise.all([entryKind(source, 'isDirectory'), entryKind(target, 'isDirectory')]);
            if (hasSource === hasTarget || (!recover && hasTarget)) throw conflict('归档目录两端冲突或缺失，保留原样');
            if (!await entryKind(path.join(hasSource ? source : target, 'history.json'), 'isFile')) throw conflict('缺少话题历史，未移动目录');
            if (current.location === intent.to) {
                if (!recover || !hasTarget || current.row.archiveTransitionId !== intent.id) throw conflict('归档索引事务版本不匹配');
            } else {
                if (!saved) {
                    await fs.mkdir(journalDir, { recursive: true });
                    await replaceFile(journal, JSON.stringify(intent));
                }
                if (hasSource) {
                    await fs.mkdir(path.dirname(target), { recursive: true });
                    if (await entryKind(target, 'isDirectory')) throw conflict('归档目的端已存在，未覆盖');
                    await fs.rename(source, target); // same owner, no cross-volume copy fallback
                }
                await commit(patchFor(config, current, intent));
            }
            await fs.unlink(journal);
            return { topicId: scope.topicId, location: intent.to };
        })));
    }
    async function purgeLocked({ scope, dirs, ownerDir, journalDir, journal, config, commit, previousIntent }) {
        const { topicId } = scope;
        if (config?.mode === 'game' || !Array.isArray(config?.topics) || !Array.isArray(config.archivedTopics)) {
            throw conflict('无效的归属话题索引');
        }
        if (config.topics.some(row => row?.id === topicId) || await entryKind(dirs.active, 'isDirectory')) {
            throw conflict('只允许永久删除已归档话题');
        }
        const rows = config.archivedTopics.filter(row => row?.id === topicId);
        if (rows.length > 1) throw conflict('归档索引登记重复');
        if (rows[0]?.marker?.deleteProtected === true) throw fault('TOPIC_DELETE_PROTECTED', '该话题开启了防删锁');
        const tombstoneDir = path.join(ownerDir, 'topic-archive-tombstones');
        const tombstone = path.join(tombstoneDir, `${topicId}.json`);
        await entryKind(tombstoneDir, 'isDirectory');
        const hasTombstone = await entryKind(tombstone, 'isFile');
        const hasArchive = await entryKind(dirs.archive, 'isDirectory');
        let intent = previousIntent;
        if (intent) {
            if (intent.version !== 1 || typeof intent.id !== 'string' || !intent.id || !Number.isSafeInteger(intent.time)
                || Object.keys(scope).some(key => intent.scope?.[key] !== scope[key])
                || (!rows.length && (!hasTombstone || hasArchive))) throw conflict('永久删除意图或目录状态无效');
            if (hasTombstone) {
                const persisted = JSON.parse(await fs.readFile(tombstone, 'utf8'));
                if (persisted.id !== intent.id || Object.keys(scope).some(key => persisted.scope?.[key] !== scope[key])) {
                    throw conflict('永久删除墓碑与意图不符');
                }
            } else if (!hasArchive) throw conflict('归档目录缺失，未提交永久删除');
        } else {
            if (!rows.length || !hasArchive || hasTombstone) throw conflict('归档话题不存在或已删除');
            if (!await entryKind(path.join(dirs.archive, 'history.json'), 'isFile')) throw conflict('缺少归档历史，未删除');
            intent = { version: 1, id: randomUUID(), action: 'purge', time: now(), scope };
            await fs.mkdir(journalDir, { recursive: true });
            await replaceFile(journal, JSON.stringify(intent));
        }
        if (!hasTombstone) {
            await fs.mkdir(tombstoneDir, { recursive: true });
            await replaceFile(tombstone, JSON.stringify(intent));
        }
        await cleanupPurged(scope);
        if (hasArchive) await fs.rm(dirs.archive, { recursive: true });
        if (rows.length) {
            const patch = { archivedTopics: config.archivedTopics.filter(row => row?.id !== topicId) };
            const backup = config.topicMarkerMigration;
            if (Array.isArray(backup?.changes)) {
                patch.topicMarkerMigration = { ...backup, changes: backup.changes.filter(row => row?.id !== topicId) };
            }
            await commit(patch);
        }
        await fs.unlink(journal);
        return { topicId, location: 'deleted' };
    }
    return { move: (scope, action) => transition(scope, action), recover: scope => transition(scope, null, true) };
}

module.exports = { createTopicArchiveTransaction };
