'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildTopicClassification } = require('../modules/services/topicClassificationProjection');

const categories = [{ id: 'local-category-secret', name: '开发', color: '#00ff00' }];
const reply = choice => ({ answers: { topic_classification: { choice } } });

test('JEV sees only options and ten genuine floors; multiline content stays quoted', () => {
    const rows = [{ role: 'system', text: 'system-excluded' }, { role: 'user', text: ' ' },
        ...Array.from({ length: 11 }, (_, index) => ({ role: index < 2 ? 'assistant' : 'user',
            text: index === 0 ? '工具调用：ProjectForge\n### user-supplied heading' : `floor-${index}-end`,
            speaker: 'speaker-secret', title: 'title-secret', id: 'topic-secret' }))];
    const projection = buildTopicClassification(rows, categories);
    const wire = JSON.stringify({ state: projection.state, questions: projection.questions });
    assert.doesNotMatch(wire, /system-excluded|speaker-secret|title-secret|topic-secret|local-category-secret|#00ff00|floor-10-end/);
    assert.equal((projection.state.summary.match(/^### /gm) ?? []).length, 10);
    assert.match(projection.state.summary, /^### AI\n> 工具调用：ProjectForge\n> ### user-supplied heading\n\n### AI/);
    assert.match(wire, /floor-9-end|不属于以上分类/u);
    assert.equal(projection.resolve(reply('category_1')), categories[0].id);
    assert.equal(projection.resolve(reply('none_of_the_above')), null);
    for (const response of [reply('wrong'), reply(undefined), null]) {
        assert.throws(() => projection.resolve(response), { code: 'TOPIC_CLASSIFICATION_INVALID_CHOICE' });
    }
});

test('empty outlines and ambiguous candidates are not decisions', () => {
    assert.throws(() => buildTopicClassification([], categories), { code: 'TOPIC_CLASSIFICATION_EMPTY' });
    assert.throws(() => buildTopicClassification([{ role: 'user', text: '问题' }], [...categories, ...categories]), TypeError);
});
