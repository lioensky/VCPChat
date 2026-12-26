'use strict';
const { randomUUID } = require('node:crypto');

const MAX_CATEGORIES = 254; // JEV choice also reserves one option for none-of-the-above.
const ordinary = topic => typeof topic?.id === 'string' && !topic.id.startsWith('sidechat_');
function withManualCategory(topic, categoryId, idFactory) {
    const { categoryJobId: _cleared, ...rest } = topic;
    return { ...rest, categoryId, categoryRevision: idFactory() };
}

function getTopicCategories(config) {
    return Array.isArray(config?.topicCategories) ? config.topicCategories : [];
}

function getTopicCategoryInventory(config) {
    const counts = new Map();
    for (const topics of [config?.topics, config?.archivedTopics]) {
        if (!Array.isArray(topics)) continue;
        for (const row of topics) if (row?.categoryId) counts.set(row.categoryId, (counts.get(row.categoryId) ?? 0) + 1);
    }
    return getTopicCategories(config).map(row => ({ ...row, count: counts.get(row.id) ?? 0 }));
}
function applyTopicCategoryOperation(config, request, { idFactory = randomUUID } = {}) {
    if (!Array.isArray(config?.topics) || !request || typeof request !== 'object') throw new TypeError('无效的话题分类操作');
    if (config.mode === 'game') throw new Error('游戏话题不属于话题库');
    const current = getTopicCategories(config);
    const category = request.action === 'create' ? null : current.find(row => row?.id === request.categoryId);
    switch (request.action) {
    case 'create':
    case 'edit': {
        if (request.action === 'edit' && !category) throw new Error('分类已不存在');
        if (request.action === 'create' && current.length >= MAX_CATEGORIES) throw new Error('分类数量已达上限');
        const name = typeof request.name === 'string' ? request.name.trim().normalize('NFC') : '';
        if (!name || Array.from(name).length > 48 || /\p{Cc}/u.test(name)) throw new TypeError('分类名称须为 1–48 字');
        const color = request.color;
        if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) throw new TypeError('分类颜色须为六位十六进制色值');
        if (current.some(row => row.id !== category?.id && row.name?.toLowerCase() === name.toLowerCase())) throw new Error('该归属已存在同名分类');
        const updated = { id: category?.id ?? idFactory(), name, color: color.toLowerCase() };
        return { topicCategories: category ? current.map(row => row === category ? updated : row) : [...current, updated] };
    }
    case 'remove':
    case 'merge': {
        if (!category) throw new Error('分类已不存在');
        if (request.expectedCount !== undefined && getTopicCategoryInventory(config).find(row => row.id === category.id).count !== request.expectedCount) {
            throw new Error('受影响话题数量已改变，请重新确认');
        }
        const to = request.action === 'remove' ? null : request.targetCategoryId;
        if (request.action === 'merge' && (to === category.id || !current.some(row => row.id === to))) throw new Error('合并目标已不存在或与来源相同');
        const remap = topic => topic?.categoryId === category.id
            ? withManualCategory(topic, to, idFactory) : topic;
        return { topicCategories: current.filter(row => row !== category), topics: config.topics.map(remap),
            ...(Array.isArray(config.archivedTopics) ? { archivedTopics: config.archivedTopics.map(remap) } : {}) };
    }
    case 'assign': {
        if (request.location !== undefined && !['active', 'archive'].includes(request.location)) throw new TypeError('无效的话题范围');
        if (request.categoryId !== null && !category) throw new Error('分类已不存在');
        const source = request.location === 'archive' ? config.archivedTopics : config.topics;
        if (!Array.isArray(source) || !Array.isArray(request.topicIds) || request.topicIds.length === 0
            || request.topicIds.length > 20000 || request.topicIds.some(id => typeof id !== 'string' || !id)) throw new TypeError('无效的话题选择');
        const ids = new Set(request.topicIds);
        const members = new Set(source.filter(ordinary).map(row => row.id));
        if ([...ids].some(id => !members.has(id))) throw new Error('选择中有话题已删除、移动或不属于此归属，请刷新后重试');
        return { [request.location === 'archive' ? 'archivedTopics' : 'topics']: source.map(row => ids.has(row.id)
            ? withManualCategory(row, request.categoryId, idFactory) : row) };
    }
    default: throw new TypeError('不支持的话题分类操作');
    }
}

module.exports = { MAX_CATEGORIES, applyTopicCategoryOperation, getTopicCategories, getTopicCategoryInventory };
