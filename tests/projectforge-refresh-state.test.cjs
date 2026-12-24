'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const read = name => fs.readFileSync(path.join(__dirname, '../ProjectForgemodules', name), 'utf8');
const slice = (source, from, to) => source.slice(source.indexOf(from), source.indexOf(to));

test('the workspace picker shows the workspace that was loaded', async t => {
    const dom = new JSDOM('<select id="git-workspace-select"></select>', { runScripts: 'outside-only', url: 'https://projectforge.local/' });
    t.after(() => dom.window.close());
    const w = dom.window;
    const asked = [];
    const add = w.document.addEventListener.bind(w.document);
    w.document.addEventListener = (name, ...args) => { if (name !== 'DOMContentLoaded') add(name, ...args); };
    w.escapeHtml = String;
    w.toast = () => {};
    w.$ = id => {
        let el = w.document.getElementById(id);
        if (!el) {
            el = w.document.createElement('div');
            el.id = id;
            w.document.body.append(el);
        }
        return el;
    };
    const workspaces = [{ id: 'first', alias: '甲', path: 'D:/a' }, { id: 'second', alias: '乙', path: 'D:/b' }];
    w.api = {
        gitListWorkspaces: async () => ({ success: true, data: { workspaces, activeWorkspaceId: 'second' } }),
        gitStatus: async id => { asked.push(id); return { success: false, error: 'stop here' }; },
    };
    w.eval(read('projectforge-git.js').replace(/\}\)\(\);\s*$/, 'window.__gitTest = { git, loadWorkspaces }; })();'));
    w.__gitTest.git.enabled = true;
    await w.__gitTest.loadWorkspaces();
    assert.deepEqual(asked, ['second']);
    assert.equal(w.$('git-workspace-select').value, 'second');
    assert.equal(w.$('git-workspace-select').title, 'D:/b');
});

function blueprintContext(api) {
    const source = read('projectforge-blueprint.js');
    const context = { api, call: p => p, escapeHtml: String, BULK_BATCH_CHUNK: 40 };
    vm.runInNewContext(slice(source, 'async function bpFetchMissingBatches(', 'async function bpHydrateSymbolsAsync(')
        + slice(source, 'function bpRenderSymbolChipsHtml(', '/** 卡片'), context);
    return context;
}

for (const bulk of [false, true]) {
    test(`a batch that failed to load is not remembered as empty (${bulk ? 'after bulk read failed' : 'single reads'})`, async () => {
        const { bpFetchMissingBatches } = blueprintContext({
            ...(bulk ? { projectForgeGetBatchBulk: async () => { throw new Error('offline'); } } : {}),
            projectForgeGetBatch: async (_id, batch) => {
                if (batch === 2) throw new Error('offline');
                return { nodes: [{ id: 10 }] };
            },
        });
        const cache = { byBatch: new Map() };
        assert.equal(await bpFetchMissingBatches('p', [{ id: 1 }, { id: 2 }], cache), 1);
        assert.deepEqual([...cache.byBatch.keys()], [1], 'the failed batch must be asked for again next time');
    });
}

test('the "+N" of a symbol summary counts every symbol that is not shown', () => {
    const { bpRenderSymbolChipsHtml } = blueprintContext({});
    const symbols = n => Array.from({ length: n }, (_, i) => ({ name: `s${i}`, change: 'added' }));
    assert.match(bpRenderSymbolChipsHtml({ symbols: symbols(2), totalChanged: 5 }), />\+3</);
    assert.match(bpRenderSymbolChipsHtml({ symbols: symbols(6) }), />\+2</);
    assert.doesNotMatch(bpRenderSymbolChipsHtml({ symbols: symbols(2), totalChanged: 2 }), /pf-sym-more/);
});
