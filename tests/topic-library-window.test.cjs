'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setImmediate: tick } = require('node:timers/promises');
const { JSDOM } = require('jsdom');
const root = path.join(__dirname, '../TopicLibrarymodules');

test('window shows real speaker avatar, follows sidebar, and submits frozen cross-page IDs', async t => {
    const dom = new JSDOM(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), { runScripts: 'outside-only' });
    t.after(() => dom.window.close());
    const { window } = dom;
    const $ = id => window.document.getElementById(id);
    const calls = [];
    let publishSort;
    const preferences = { current: 'group:g1', mode: 'manual', preferred: 'created', pins: [['t1', 0]], overrides: [] };
    let started;
    const previewTitle = '<img src=x>';
    const stickerText = `AI only <img src="http://example.test/images/小克表情包/害羞捂脸.png" width="125"> <IMG alt="src='fake'" SRC='http://example.test/images/%E8%A1%A8%E6%83%85%E5%8C%85/%E8%B4%B4%E8%B4%B4.gif?v=2'> <img src="/photos/cat.png">`;
    const displayedText = 'AI only [表情:害羞捂脸] [表情:贴贴] <img src="/photos/cat.png">';
    const rows = [{ role: 'assistant', speakerId: 'a1', text: stickerText }, { role: 'user', text: 'first real user' }];
    window.topicLibrary = {
        owners: async () => ({ owners: [{ itemType: 'agent', itemId: 'a1', name: 'Kerr', avatar: 'file:///avatars/kerr.png' },
            { itemType: 'group', itemId: 'g1', name: 'Test Group' }],
        initialScope: { itemType: 'group', itemId: 'g1' }, sortPreferences: preferences, userAvatar: 'file:///avatars/user.png' }),
        onSortChanged: cb => { publishSort = cb; },
        onOwnerChanged() {},
        categories: async () => [],
        classificationStatus: async () => null,
        query: async request => { calls.push(request); return { page: request.page, total: 100,
            items: [{ id: `t${request.page}`, title: previewTitle, status: 'ready', rows }] }; },
        preview: async () => ({ status: 'ready', rows }),
        select: async () => ['t1', 't2', 't3'],
        startBatch: async request => { started = request; return null; },
        batchStatus: async () => null,
    };
    window.eval(fs.readFileSync(path.join(root, 'library.js'), 'utf8'));
    await tick();
    assert.equal(calls.at(-1).itemType, 'group');
    assert.equal(calls.at(-1).sortMode, 'manual');
    assert.equal(calls.at(-1).pins[0][0], 't1');
    assert.equal($('cards').querySelector('.card strong').textContent, previewTitle);
    assert.deepEqual([...$('cards').querySelectorAll('img')].map(img => img.src), ['file:///avatars/kerr.png', 'file:///avatars/user.png']);
    $('cards').querySelector('.card').click();
    await tick();
    assert.equal($('cards').querySelector('.floor-text').textContent, displayedText);
    assert.equal($('preview').querySelector('.floor-text').textContent, displayedText);
    assert.equal(rows[0].text, stickerText);
    publishSort({ ...preferences, mode: 'activity' });
    await tick();
    assert.equal(calls.at(-1).sortMode, 'activity');
    $('sort').value = 'created';
    $('sort').dispatchEvent(new window.Event('change'));
    await tick();
    publishSort({ ...preferences, mode: 'manual' });
    await tick();
    assert.equal(calls.at(-1).sortMode, 'created');
    $('select-page').click();
    $('next').click();
    await tick();
    assert.match($('selection-count').textContent, /已选 1/);
    $('select-page').click();
    $('generate').click();
    await tick();
    assert.deepEqual(Array.from(started.topicIds), ['t1', 't2']);
    $('select-all').click();
    await tick();
    assert.match($('selection-count').textContent, /已选 3/);
    $('owner').value = '0';
    $('owner').dispatchEvent(new window.Event('change'));
    await tick();
    assert.match($('selection-count').textContent, /已选 0/);
    assert.equal(calls.at(-1).sortMode, 'created');
});
