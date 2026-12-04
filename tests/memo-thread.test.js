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
    get.context = dom.getInternalVMContext();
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

test('exploration detour preserves the originating chunk and does not submit the node draft', async t => {
    const calls = [];
    const get = fixture(t, async url => {
        calls.push(url);
        return url.endsWith('/events') ? stream() : Response.json({ ...job, result: { chunks: [job.result.chunks[0], {index:'notes', path:'notes/entry.txt', text:'source'}] } });
    });
    const doc = get('form').ownerDocument;
    const w = doc.defaultView;
    Object.assign(w, {apiFetch: async () => ({folders:['notes']}), hiddenFolders:new Set()});
    require('node:vm').runInContext(memo('memo-graph.js') + '\nwindow.graphTest = { dismissAssociationConfig, closeNeuralGraph, graphState };', get.context);
    get('query').value = 'first';
    get('form').querySelector('[type=submit]').click();
    await until(() => get('events').children.length === 3);
    const links = [...get('chunks').querySelectorAll('button')].filter(button => button.textContent === '展开联想');
    assert.equal(links.length, 1);
    const [link] = links;
    link.click();
    assert.equal(w.graphTest.graphState.sourceMemo.path, 'notes/entry.txt');
    w.graphTest.dismissAssociationConfig();
    assert.equal(get('overlay').hidden, false);
    assert.equal(doc.activeElement, link);
    link.click();
    // Simulate the canvas surface after starting; navigation uses the real close handler.
    doc.getElementById('assoc-config-modal').style.display = 'none';
    doc.getElementById('neural-graph-overlay').style.display = 'flex';
    w.graphTest.graphState.selectedNode = {name:'another entry'};
    doc.getElementById('node-thread-btn').click();
    assert.match(get('query').value, /another entry/);
    assert.equal(get('config').open, true);
    get('close-config').click();
    w.graphTest.closeNeuralGraph();
    assert.equal(doc.activeElement, link);
    assert.ok(get('chunks').contains(link));
    assert.equal(calls.length, 2);
});

test('workbench collects explicit unique sources across chunks and preserves the writing draft', async t => {
    const get = fixture(t, async url => url.endsWith('/events') ? stream() : Response.json({ ...job, result: { chunks: ['a','a','b'].map(name => ({ index: 'notes', path: `notes/${name}.txt`, text: name })) } }));
    const doc = get('form').ownerDocument, w = doc.defaultView;
    require('node:vm').runInContext(memo('memo-workbench.js'), get.context);
    w.DiaryWorkbench.init();
    const draft = doc.getElementById('workbench-new-content'); draft.value = '未发布';
    get('query').value = 'test'; get('form').querySelector('[type=submit]').click();
    await until(() => get('chunks').querySelectorAll('.thread-chunk').length === 3);
    assert.ok(doc.getElementById('neural-graph-overlay').contains(get('chunks')));
    assert.equal(doc.getElementById('neural-graph-overlay').style.display, 'flex');
    const boxes = get('chunks').querySelectorAll('input'); boxes[0].click(); boxes[2].click();
    assert.equal(boxes[1].checked, true); assert.equal(w.DiaryWorkbench.selectedMemos.length, 0);
    get('collect').click(); await until(() => doc.getElementById('workbench-overlay').dataset.pane === 'writing');
    assert.equal(draft.value, '未发布'); assert.equal(w.DiaryWorkbench.selectedMemos.length, 2);
    const edits = doc.querySelectorAll('#workbench-reference-grid .edit-ref-btn'); assert.equal(edits.length, 2);
    let opened; w.openMemo = memo => { opened = memo; }; edits[1].click(); assert.equal(opened.name, 'b.txt');
    doc.getElementById('wb-thread').click(); assert.equal(get('chunks').querySelectorAll('.thread-chunk').length, 3);
});

test('thread graph lays out real recall hops, preserves back edges and does not fabricate missing parents', t => {
    const get = fixture(t, async () => { throw new Error('unexpected request'); });
    const { runInContext } = require('node:vm');
    runInContext(memo('memo-graph.js'), get.context);
    const build = runInContext('buildThreadGraph', get.context);
    const query = { source: 'main', mode: 'query:river' };
    const from = parentId => ({ source: `chunk:${parentId}`, parentId, mode: 'chunk:river' });
    const chunks = [1, 2, 3, 4, 5].map(id => ({ id, index: 'notes', path: `notes/${id < 3 ? 'same' : id}.txt`, text: `block ${id}` }));
    const { nodes, links } = build('query', { chunks, diagnostics: { nodes: [
        { id: 1, edges: [query, from(3)] },
        { id: 2, edges: [from(1)] },
        { id: 3, edges: [from(2), from(1)] },
        { id: 4, edges: [from(2), from(3), from(2)] },
        { id: 5, edges: [from(99)] },
        { id: 99, edges: [query] }
    ] } });
    assert.deepEqual(Array.from(nodes, node => node.depth), [0, 1, 2, 2, 3, undefined]);
    assert.equal(nodes[1].path, nodes[2].path);
    runInContext('applyThreadLayout', get.context)(nodes, 'recall');
    assert.ok(nodes[2].x > nodes[1].x);
    assert.deepEqual(Array.from(links, ({ source, target }) => `${source.id}->${target.id}`),
        ['thread-root->1', '3->1', '1->2', '2->3', '1->3', '2->4', '3->4']);
});
