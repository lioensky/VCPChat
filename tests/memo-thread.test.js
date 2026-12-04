'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const { JSDOM } = require('jsdom');

const memo = path => readFileSync(require('node:path').join(__dirname, '..', 'Memomodules', path), 'utf8');
const source = memo('memo-thread.js');
const rawText = '<img src=x onerror=alert(1)>\r\n  原文';
const job = { jobId: 'one', status: 'complete', startedAt: 1000, result: { chunks: [{ id: 7, index: 'notes', ordinal: 3, text: rawText }] } };

function fixture(t, respond) {
    const dom = new JSDOM(memo('memo.html'), { runScripts: 'outside-only' });
    t.after(() => dom.window.close());
    const w = dom.window;
    const get = id => w.document.getElementById(`thread-${id}`);
    get('config').showModal = () => { get('config').open = true; };
    get('config').close = () => { get('config').open = false; };
    Object.assign(w, { serverBaseUrl: 'https://memo.example/', apiAuthHeader: 'Basic mock-admin', currentFolder: 'notes',
        memoFolderCatalog: ['notes', 'another', 'hidden-in-memo'], TextDecoder, fetch: respond });
    w.eval(source);
    get('open').click();
    return get;
}

function stream() {
    const lines = 'id: 2\r\nevent: reset\r\ndata: {"status":"complete"}\r\n\r\nid: 3\r\ndata: {"type":"probe","source":"main","hits":12}\r\n\r\nid: 4\r\ndata: {"type":"terminal","status":"complete"}\r\n\r\n';
    const bytes = new TextEncoder().encode(lines);
    return new Response(new ReadableStream({ start(controller) {
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
        controller.close();
    } }), { headers: { 'content-type': 'text/event-stream' } });
}

async function until(check) {
    for (let i = 0; i < 100; i++) {
        if (check()) return;
        await delay(10);
    }
    assert.fail('UI did not settle');
}

test('submits a weighted query, displays cached raw text once and parses split SSE replay frames', async t => {
    const calls = [];
    const get = fixture(t, async (url, options) => {
        calls.push({ url, options });
        return url.endsWith('/events') ? stream() : Response.json({ ...job, reused: 'history' });
    });
    get('query').value = '查脉络';
    get('add').click();
    const [secondary, weight] = get('subs').querySelectorAll('input');
    secondary.value = '查纠正';
    weight.value = '.4';
    get('form').querySelector('[type=submit]').click();
    await until(() => get('events').children.length === 3);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://memo.example/admin_api/memory/threads');
    assert.equal(calls[0].options.headers.Authorization, 'Basic mock-admin');
    assert.deepEqual(JSON.parse(calls[0].options.body), { query: '查脉络', scope: 'all', subqueries: [{ text: '查纠正', weight: .4 }], refresh: false });
    assert.match(get('status').textContent, /命中历史/);
    assert.match(get('events').textContent, /12 个命中/);
    assert.equal(get('chunks').querySelector('pre').textContent, rawText);
    assert.equal(get('chunks').querySelector('img'), null);
    get('back').click();
    assert.equal(get('overlay').hidden, true);
    assert.equal(calls.some(({ options }) => options.method === 'DELETE'), false);
});

test('lists history and opens an archived job with its recorded queue', async t => {
    const calls = [];
    const get = fixture(t, async url => {
        calls.push(url);
        if (url.includes('?')) return Response.json({ items: [{ ...job, input: { query: '旧查询', diaries: ['notes'] } }], nextOffset: null });
        return url.endsWith('/events') ? stream() : Response.json(job);
    });
    get('history-q').value = '旧';
    get('history').click();
    await until(() => get('history-list').querySelector('button'));
    assert.equal(new URL(calls[0]).searchParams.get('q'), '旧');
    get('history-list').querySelector('button').click();
    await until(() => get('events').children.length === 3);
    assert.equal(get('title').textContent, '旧查询');
    assert.equal(get('chunks').querySelector('pre').textContent, rawText);
    assert.equal(calls.length, 3);
});

test('manual mode uses the loaded Memo catalog without requesting indices and submits only checked entries', async t => {
    let payload;
    const get = fixture(t, async (url, options) => {
        assert.ok(!url.endsWith('/indices'), 'the Memo catalog is already loaded');
        if (url.endsWith('/events')) return stream();
        payload = JSON.parse(options.body);
        return Response.json(job);
    });
    get('scope').value = 'selected';
    const { Event } = get('scope').ownerDocument.defaultView;
    get('scope').dispatchEvent(new Event('change'));
    assert.equal(get('diaries').querySelectorAll('input').length, 3);
    assert.equal(payload, undefined);
    const [notes, , hidden] = get('diaries').querySelectorAll('input');
    assert.equal(notes.checked, true);
    hidden.click();
    const search = get('index-search');
    search.value = 'no-match';
    search.dispatchEvent(new Event('input'));
    assert.equal(get('index-empty').hidden, false);
    search.value = ' NOTES ';
    search.dispatchEvent(new Event('input'));
    assert.equal(get('index-empty').hidden, true);
    assert.equal(notes.closest('label').hidden, false);
    assert.equal(hidden.closest('label').hidden, true);
    assert.equal(hidden.checked, true);
    get('query').value = '手选';
    get('form').querySelector('[type=submit]').click();
    await until(() => get('events').children.length === 3);
    assert.deepEqual(payload, { query: '手选', scope: 'selected', diaries: ['notes', 'hidden-in-memo'], subqueries: [], refresh: false });
});

test('shows the concrete index rejected by the backend', async t => {
    const get = fixture(t, async () => Response.json({ code: 'INDICES_NOT_INDEXED',
        error: '所选日记本未出现在当前知识库索引目录', indices: ['notes'] }, { status: 400 }));
    get('scope').value = 'selected';
    const { Event } = get('scope').ownerDocument.defaultView;
    get('scope').dispatchEvent(new Event('change'));
    get('query').value = '查脉络';
    get('form').querySelector('[type=submit]').click();
    await until(() => get('status').textContent.includes('(400)'));
    assert.equal(get('status').textContent, '所选日记本未出现在当前知识库索引目录：notes (400)');
});
