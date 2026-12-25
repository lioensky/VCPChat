import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import searchManager from '../modules/searchManager.js';

const template = JSDOM.fragment(readFileSync(new URL('../main.html', import.meta.url), 'utf8'))
    .querySelector('#globalSearchModalTemplate').outerHTML;
const helperSource = readFileSync(new URL('../modules/ui-helpers.js', import.meta.url), 'utf8');
const flush = () => new Promise(resolve => setTimeout(resolve, 5));

async function setup(t) {
    const dom = new JSDOM(`<body><div id="modal-container"></div>${template}</body>`, { runScripts: 'outside-only' });
    const previous = { window: globalThis.window, document: globalThis.document };
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    dom.window.eval(helperSource);
    t.after(() => { dom.window.close(); Object.assign(globalThis, previous); });
    const reads = [];
    const api = { failNext: false };
    const agents = [{ id: 'a', name: '助手', topics: [{ id: 't', name: '话题' }] }];
    const manager = { ...searchManager, elements: {}, state: structuredClone(searchManager.state) };
    manager.init({
        electronAPI: {
            getAgents: async () => { if (api.failNext) { api.failNext = false; return { error: 'busy' }; } return agents; },
            getAgentGroups: async () => [],
        },
        chatRepository: { getHistory: () => new Promise(resolve => reads.push(resolve)) },
        uiHelper: dom.window.uiHelperFunctions, modules: { chatManager: {} },
        refs: { currentSelectedItemRef: { get: () => null }, currentTopicIdRef: { get: () => null } },
    });
    await manager.openModal();
    const shown = [];
    manager.renderSearchResults = () => shown.push(manager.state.searchResults.map(message => message.content));
    const key = (type, init = {}) => manager.elements.input.dispatchEvent(new dom.window.KeyboardEvent(type, { key: 'Enter', bubbles: true, cancelable: true, ...init }));
    return {
        manager, reads, shown, api, key,
        search: async text => {
            manager.elements.input.value = text;
            key('keydown');
            key('keyup');
            await flush();
        },
    };
}

test('confirming an input method candidate with Enter does not start the search', async t => {
    const f = await setup(t);
    f.manager.elements.input.value = 'nihao';
    // Chromium：确认候选的 keydown 仍在组字中，随后的 keyup 已经不带组字标记
    f.key('keydown', { isComposing: true, keyCode: 229 });
    f.key('keyup');
    await flush();
    assert.equal(f.reads.length, 0);
    await f.search('nihao');
    assert.equal(f.reads.length, 1);
});

test('a new term searched while the previous one is still loading wins', async t => {
    const f = await setup(t);
    await f.search('苹果');
    await f.search('香蕉');
    assert.equal(f.reads.length, 2);
    f.reads[1]([{ id: '2', content: '一根香蕉', timestamp: 2 }]);
    await flush();
    f.reads[0]([{ id: '1', content: '一个苹果', timestamp: 1 }]);
    await flush();
    assert.deepEqual(f.shown, [['一根香蕉']]);
});

test('a search left running when the window closed does not appear after reopening', async t => {
    const f = await setup(t);
    await f.search('苹果');
    f.manager.closeModal();
    await f.manager.openModal();
    f.reads[0]([{ id: '1', content: '一个苹果', timestamp: 1 }]);
    await flush();
    assert.deepEqual(f.shown, []);
    await f.search('苹果');
    assert.equal(f.reads.length, 2);
});

test('the same term can be searched again after a failure', async t => {
    const f = await setup(t);
    f.manager.escapeHtml = String;
    f.api.failNext = true;
    await f.search('苹果');
    assert.equal(f.reads.length, 0);
    await f.search('苹果');
    assert.equal(f.reads.length, 1);
});
