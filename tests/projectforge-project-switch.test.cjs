'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = name => fs.readFileSync(path.join(__dirname, '../ProjectForgemodules', name), 'utf8');
const slice = (source, from, to) => source.slice(source.indexOf(from), source.indexOf(to));

function projectFixture() {
    const source = read('projectforge.js');
    const replies = {}, shown = [], errors = [];
    const state = { currentId: null, detail: null };
    const context = {
        state, window: {}, document: { querySelector: () => null },
        api: { projectForgeGetProject: id => new Promise((resolve, reject) => { replies[id] = { resolve, reject }; }) },
        call: p => p, toast: message => errors.push(message), $: () => ({}),
        renderHeader: () => shown.push(state.detail.project.id),
    };
    for (const name of ['renderProjectList', 'renderOverview', 'renderTimeline', 'renderFiles', 'renderReport', 'switchTab']) context[name] = () => {};
    vm.runInNewContext(slice(source, 'function showProjectView(show)', 'function renderHeader()'), context);
    return { state, replies, shown, errors, select: context.selectProject };
}

test('a slow project read does not replace the project selected afterwards', async () => {
    const f = projectFixture();
    const first = f.select('one'), second = f.select('two');
    f.replies.two.resolve({ project: { id: 'two' } });
    await second;
    f.replies.one.resolve({ project: { id: 'one' } });
    await first;
    assert.equal(f.state.detail.project.id, 'two');
    assert.deepEqual(f.shown, ['two']);
});

test('a failed read of the previous project is not reported against the current one', async () => {
    const f = projectFixture();
    const first = f.select('one'), second = f.select('two');
    f.replies.one.reject(new Error('gone'));
    await first;
    f.replies.two.resolve({ project: { id: 'two' } });
    await second;
    assert.deepEqual(f.errors, []);
    assert.deepEqual(f.shown, ['two']);
});
