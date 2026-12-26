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

test('window distinguishes classified vs unmatched JEV counts, preview hints, and unmatched card badges', async t => {
    const dom = new JSDOM(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), { runScripts: 'outside-only' });
    t.after(() => dom.window.close());
    const { window } = dom;
    const $ = id => window.document.getElementById(id);
    window.HTMLDialogElement.prototype.showModal ??= function showModal() { this.open = true; };
    window.HTMLDialogElement.prototype.close ??= function close() { this.open = false; };
    window.topicLibrary = {
        owners: async () => ({ owners: [{ itemType: 'agent', itemId: 'a1', name: '星阑' }],
            initialScope: { itemType: 'agent', itemId: 'a1' }, sortPreferences: null, userAvatar: null }),
        onSortChanged() {},
        onOwnerChanged() {},
        categories: async () => [{ id: 'c1', name: '华空城工程', color: '#4f86f7' }],
        classificationStatus: async () => ({
            id: 'job-1',
            state: 'finished',
            scope: { itemType: 'agent', itemId: 'a1' },
            counts: { pending: 0, done: 5, classified: 3, unmatched: 2, skipped: 1, failed: 0 },
            failures: [],
        }),
        classificationPreview: async () => ({
            options: ['华空城工程'],
            counts: { ready: 2, needsOutline: 0, empty: 1, classified: 0, missing: 0 },
            previouslyUnmatched: 2,
            samples: ['### 用户\n> 示例'],
            token: 'tok-1',
        }),
        query: async () => ({
            page: 1,
            total: 3,
            items: [
                { id: 't1', title: '已分话题', status: 'ready', categoryId: 'c1', jevUnmatched: false, rows: [] },
                { id: 't2', title: '跨界话题', status: 'ready', categoryId: null, jevUnmatched: true, rows: [] },
                { id: 't3', title: '新建话题', status: 'empty', categoryId: null, jevUnmatched: false, rows: [] },
            ],
        }),
        preview: async () => ({ status: 'ready', rows: [] }),
        select: async () => ['t2', 't3'],
        batchStatus: async () => null,
    };
    window.eval(fs.readFileSync(path.join(root, 'library.js'), 'utf8'));
    await tick();
    await tick();
    assert.match($('jev-status').textContent, /归入分类 3，判为无匹配 2，待处理 0，跳过 1，失败 0/);
    const cards = [...$('cards').querySelectorAll('.card')];
    assert.equal(cards[0].querySelector('.category-badge')?.textContent, '华空城工程');
    assert.equal(cards[0].querySelector('.category-badge-unmatched'), null);
    assert.equal(cards[1].querySelector('.category-badge-unmatched')?.textContent, 'JEV 判无匹配');
    assert.equal(cards[2].querySelector('.category-badge'), null);

    $('select-page').click();
    $('jev-preview').click();
    await tick();
    assert.match($('jev-counts').textContent, /就绪 2；待补 0（其中 2 项曾判无匹配）；空摘要 1/);
});
