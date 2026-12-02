'use strict';

(function expose(root, make) {
    if (typeof module === 'object' && module.exports) module.exports = make();
    else root.topicOrder = make();
})(globalThis, () => {
    function keepPinnedPositions(topics, pins = new Map()) {
        if (!pins.size) return topics;
        const validPin = id => Number.isSafeInteger(pins.get(id)) && pins.get(id) >= 0;
        const fixed = topics.filter(t => validPin(t.id)).sort((a, b) => pins.get(a.id) - pins.get(b.id));
        const result = topics.filter(t => !validPin(t.id));
        return [...fixed, ...result];
    }

    function sortTopics(topics, { mode = 'created', activity = new Map(), pins } = {}) {
        // Equal times retain the authoritative configuration order, as the sidebar already does.
        const sorted = mode === 'manual' ? topics : [...topics].sort((a, b) =>
            (mode === 'activity' && ((activity.get(b.id) || 0) - (activity.get(a.id) || 0)))
            || (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
        return keepPinnedPositions(sorted, pins);
    }

    function moveRelative(topics, { sourceId, anchorId, side }, pins = new Map()) {
        if (typeof sourceId !== 'string' || typeof anchorId !== 'string' || sourceId === anchorId
            || !['before', 'after'].includes(side)) throw new TypeError('无效的话题移动');
        const eligible = id => !id.startsWith('sidechat_') && topics.some(row => row?.id === id);
        if (!eligible(sourceId) || !eligible(anchorId)) throw new Error('源话题或锚点已不在活跃列表');
        if (pins.has(sourceId) || pins.has(anchorId)) throw new Error('不能移动固定话题或以固定话题为锚点');
        const next = topics.slice();
        const [source] = next.splice(next.findIndex(row => row?.id === sourceId), 1);
        next.splice(next.findIndex(row => row?.id === anchorId) + (side === 'after' ? 1 : 0), 0, source);
        return next;
    }

    return Object.freeze({ keepPinnedPositions, sortTopics, moveRelative });
});
