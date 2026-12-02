'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { previewMarkerMigration, applyMarkerMigration } = require('../modules/services/topicMarkerMigration');
const row = (id, label, color) => ({ id, marker: { label, color, note: 'keep', deleteProtected: true } });
const fixture = () => ({ topics: [row('ok', '项目', '#123'), row('bare', '', '#123'), row('a', '歧义', '#123'), row('b', '歧义', '#456'), row('sidechat_1', '旁聊', '#789')], archivedTopics: [row('archived', '项目', '#112233')] });
const request = (config, action) => ({ token: previewMarkerMigration(config).token, action });

test('preview uses actual explicit labels and the apply / rollback round trip does not touch old markers', () => {
    const config = fixture();
    const preview = previewMarkerMigration(config);
    assert.deepEqual(preview.proposals, [{ name: '项目', color: '#112233', categoryId: null, topicIds: ['ok', 'archived'] }]);
    assert.equal(preview.colorOnly, 1);
    assert.equal(preview.ambiguous, 2);
    const migrated = { ...config, ...applyMarkerMigration(config, request(config, 'apply')) };
    assert.match(migrated.topics[0].categoryId, /^[0-9a-f-]+$/);
    assert.equal(migrated.topics[0].marker, config.topics[0].marker);
    assert.equal(migrated.topics[1], config.topics[1]);
    assert.deepEqual(applyMarkerMigration(migrated, request(migrated, 'apply')), {});
    const rolledBack = applyMarkerMigration(migrated, request(migrated, 'rollback'));
    assert.deepEqual(rolledBack.topics, config.topics);
    assert.deepEqual(rolledBack.archivedTopics, config.archivedTopics);
    assert.deepEqual(rolledBack.topicCategories, []);
});

test('stale preview is rejected and later manual assignment blocks rollback', () => {
    const config = fixture();
    const stale = request(config, 'apply');
    config.topics[0].marker.label = '新项目';
    assert.throws(() => applyMarkerMigration(config, stale), /重新预览/);
    const migrated = { ...config, ...applyMarkerMigration(config, request(config, 'apply')) };
    migrated.topics[0].categoryRevision = 'human';
    assert.throws(() => applyMarkerMigration(migrated, request(migrated, 'rollback')), /后续编辑/);
});
