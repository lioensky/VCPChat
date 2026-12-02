'use strict';
const { createHash, randomUUID } = require('node:crypto');
const { getTopicCategories, MAX_CATEGORIES } = require('./topicCategories');
const { normalizeHexColor } = require('./topicMarkerStore');

const key = name => name.normalize('NFC').toLowerCase();
const fields = row => [row.categoryId ?? null, row.categoryRevision ?? null];
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sources = config => [config.topics, Array.isArray(config.archivedTopics) ? config.archivedTopics : []];

function previewMarkerMigration(config) {
    const [active, archived] = sources(config);
    const saved = getTopicCategories(config);
    const topics = [...active, ...archived].filter(row => typeof row?.id === 'string' && !row.id.startsWith('sidechat_'));
    const groups = new Map();
    let colorOnly = 0;
    let ambiguous = 0;
    for (const row of topics) {
        const color = normalizeHexColor(row.marker?.color);
        const name = typeof row.marker?.label === 'string' ? row.marker.label.trim().normalize('NFC') : '';
        if (!color && !name) continue;
        if (!name) { if (row.categoryId == null) colorOnly++; continue; }
        const id = key(name);
        if (!groups.has(id)) groups.set(id, { name, colors: new Set(), rows: [] });
        const group = groups.get(id);
        group.colors.add(color);
        if (row.categoryId == null) group.rows.push(row);
    }
    const proposals = [];
    let available = Math.max(0, MAX_CATEGORIES - saved.length);
    for (const [nameKey, group] of groups) {
        if (!group.rows.length) continue;
        const [color] = group.colors;
        const existing = saved.filter(row => typeof row?.name === 'string' && key(row.name) === nameKey);
        if (!color || group.colors.size !== 1 || Array.from(group.name).length > 48 || /\p{Cc}/u.test(group.name)
            || existing.length > 1 || (existing.length === 1 && existing[0].color !== color)
            || (!existing.length && available === 0)) { ambiguous += group.rows.length; continue; }
        if (!existing.length) available--;
        proposals.push({ name: group.name, color, categoryId: existing[0]?.id ?? null, topicIds: group.rows.map(row => row.id) });
    }
    const token = createHash('sha256').update(JSON.stringify([saved, topics.map(row => [row.id, fields(row), row.marker?.label, row.marker?.color])])).digest('hex');
    return { token, proposals, colorOnly, ambiguous, canRollback: !!config.topicMarkerMigration };
}

function applyMarkerMigration(config, request, idFactory = randomUUID) {
    const existing = getTopicCategories(config);
    const [active, archived] = sources(config);
    const patch = (mapping, categories, backup) => ({ topicCategories: categories, topicMarkerMigration: backup,
        topics: active.map(mapping), ...(Array.isArray(config.archivedTopics) ? { archivedTopics: archived.map(mapping) } : {}) });
    const preview = previewMarkerMigration(config);
    if (request.token !== preview.token) throw new Error('旧标记或分类已变化，请重新预览');
    if (request.action === 'rollback') {
        const backup = config.topicMarkerMigration;
        if (!backup) throw new Error('没有可回退的迁移');
        const rows = [...active, ...archived];
        const originals = new Map(backup.changes.map(row => [row.id, row]));
        const created = new Map(backup.created.map(row => [row.id, row]));
        const current = new Map();
        for (const row of rows) if (originals.has(row?.id)) current.set(row.id, current.has(row.id) ? null : row);
        if (backup.changes.some(row => !current.get(row.id) || !equal(fields(current.get(row.id)), row.after))
            || backup.created.some(row => !existing.some(category => equal(category, row)))
            || rows.some(row => created.has(row?.categoryId) && !originals.has(row.id))) throw new Error('分类已被后续编辑；自动回退会覆盖变更');
        return patch(row => {
            const original = originals.get(row?.id);
            if (!original) return row;
            const restored = { ...row };
            for (const field of ['categoryId', 'categoryRevision']) {
                if (Object.hasOwn(original.before, field)) restored[field] = original.before[field];
                else delete restored[field];
            }
            return restored;
        }, existing.filter(row => !created.has(row.id)), null);
    }
    if (request.action !== 'apply') throw new Error('未知迁移动作');
    if (!preview.proposals.length) return {};
    if (config.topicMarkerMigration) throw new Error('已有迁移备份；请先回退，不覆盖备份');
    const topics = [...active, ...archived].filter(row => row?.id);
    if (new Set(topics.map(row => row.id)).size !== topics.length) throw new Error('话题 ID 冲突，未执行迁移');
    const created = [];
    const changes = new Map();
    for (const proposal of preview.proposals) {
        const categoryId = proposal.categoryId ?? idFactory();
        if (!proposal.categoryId) created.push({ id: categoryId, name: proposal.name, color: proposal.color });
        for (const id of proposal.topicIds) changes.set(id, [categoryId, idFactory()]);
    }
    const backup = { created, changes: topics.filter(row => changes.has(row.id)).map(row => ({ id: row.id,
        before: Object.fromEntries(['categoryId', 'categoryRevision'].filter(field => Object.hasOwn(row, field)).map(field => [field, row[field]])),
        after: changes.get(row.id) })) };
    return patch(row => changes.has(row?.id) ? { ...row, categoryId: changes.get(row.id)[0], categoryRevision: changes.get(row.id)[1] } : row,
        [...existing, ...created], backup);
}

module.exports = { previewMarkerMigration, applyMarkerMigration };
