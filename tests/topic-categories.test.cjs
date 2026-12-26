'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { applyTopicCategoryOperation: apply } = require('../modules/services/topicCategories');

test('manual category assignment does not mutate legacy marker, sibling topics, or another owner', () => {
    const marker = { color: '#112233', label: '旧值', note: '保留', deleteProtected: true };
    const config = { topics: [{ id: 'a', marker }, { id: 'b' }] };
    const categories = apply(config, { action: 'create', name: ' 开发 ', color: '#abcdef' }, { idFactory: () => 'cat' });
    const owner = { ...config, ...categories };
    const request = { action: 'assign', categoryId: 'cat', topicIds: ['a', 'a'] };
    const assigned = apply(owner, request, { idFactory: () => 'rev' });
    assert.deepEqual(assigned.topics, [{ id: 'a', marker, categoryId: 'cat', categoryRevision: 'rev' }, { id: 'b' }]);
    assert.throws(() => apply(config, request), /分类已不存在/);
    assert.throws(() => apply(owner, { ...request, topicIds: ['a', 'missing'] }), /已删除/);
    const deleted = apply({ ...owner, ...assigned }, { action: 'remove', categoryId: 'cat' });
    assert.deepEqual(deleted.topicCategories, []);
    assert.equal(deleted.topics[0].categoryId, null);
    assert.equal(deleted.topics[0].marker, marker);
});

test('create cannot edit a supplied category id, edit preserves it, and merge remaps members', () => {
    const config = { topics: [{ id: 'a', categoryId: 'a' }], topicCategories: [{ id: 'a', name: '一', color: '#111111' }] };
    const extra = apply(config, { action: 'create', categoryId: 'a', name: '二', color: '#112233' }, { idFactory: () => 'b' });
    assert.deepEqual(extra.topicCategories.map(c => c.id), ['a', 'b']);
    const merged = apply({ ...config, ...extra }, { action: 'merge', categoryId: 'a', targetCategoryId: 'b' });
    assert.equal(merged.topics[0].categoryId, 'b');
    const edited = apply(config, { action: 'edit', categoryId: 'a', name: '改', color: '#334455' });
    assert.equal(edited.topicCategories[0].id, 'a');
});

test('manual assign, clear, merge and remove strip stale JEV categoryJobId to prevent false unmatched badges', () => {
    const config = {
        topics: [
            { id: 't1', categoryId: 'a', categoryJobId: 'job-1', categoryRevision: 'r1' },
            { id: 't2', categoryId: null, categoryJobId: 'job-1', categoryRevision: 'r2' },
            { id: 't3', categoryId: 'b', categoryJobId: 'job-1', categoryRevision: 'r3' },
        ],
        topicCategories: [
            { id: 'a', name: '甲', color: '#111111' },
            { id: 'b', name: '乙', color: '#222222' },
        ],
    };
    const cleared = apply(config, { action: 'assign', categoryId: null, topicIds: ['t1', 't2'] }, { idFactory: () => 'rev-clear' });
    assert.equal('categoryJobId' in cleared.topics[0], false);
    assert.equal('categoryJobId' in cleared.topics[1], false);
    assert.equal(cleared.topics[2].categoryJobId, 'job-1');

    const merged = apply(config, { action: 'merge', categoryId: 'a', targetCategoryId: 'b' }, { idFactory: () => 'rev-merge' });
    assert.equal(merged.topics[0].categoryId, 'b');
    assert.equal('categoryJobId' in merged.topics[0], false);

    const removed = apply(config, { action: 'remove', categoryId: 'b' }, { idFactory: () => 'rev-rm' });
    assert.equal(removed.topics[2].categoryId, null);
    assert.equal('categoryJobId' in removed.topics[2], false);
});
