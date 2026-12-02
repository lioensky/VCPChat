'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { moveRelative, sortTopics } = require('../modules/shared/topicOrder');
const rows = (...ids) => ids.map(id => ({ id }));
const ids = list => list.map(row => row.id);

test('anchor move merges against the latest full list and preserves concurrent insertions and top pins', () => {
    const latest = rows('first', 'fixed', 'source', 'new', 'anchor', 'tail');
    const pins = new Map([['fixed', 1]]);
    const result = moveRelative(latest, { sourceId: 'source', anchorId: 'anchor', side: 'after' }, pins);
    assert.deepEqual(ids(sortTopics(result, { mode: 'manual', pins })), ['fixed', 'first', 'new', 'anchor', 'source', 'tail']);
    assert.deepEqual(ids(sortTopics(result, { mode: 'manual' })), ['first', 'fixed', 'new', 'anchor', 'source', 'tail']);
    assert.equal(result[2], latest[3]);
    assert.equal(latest[2].id, 'source');
});

test('removed, side chat and fixed anchors do not rearrange the list', () => {
    const latest = rows('source', 'sidechat_1', 'fixed');
    for (const anchorId of ['missing', 'sidechat_1', 'fixed', 'source']) {
        assert.throws(() => moveRelative(latest, { sourceId: 'source', anchorId, side: 'before' }, new Map([['fixed', 2]])));
    }
    assert.deepEqual(ids(latest), ['source', 'sidechat_1', 'fixed']);
});
