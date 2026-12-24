const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'modules/topicListManager.js'), 'utf8');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function mountTopicList({ item, electronAPI }) {
    const dom = new JSDOM(`<!doctype html><html><body>
        <section id="tabContentTopics">
            <div class="topics-header"><input type="text" id="topicSearchInput"></div>
            <ul id="topicList" class="topic-list"></ul>
        </section>
    </body></html>`, { url: 'https://vcpchat.local/main.html', runScripts: 'outside-only' });
    const { window } = dom;
    window.requestAnimationFrame = callback => setTimeout(callback, 0);
    window.cancelAnimationFrame = clearTimeout;
    window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
    window.eval(fs.readFileSync(path.join(root, 'modules/shared/topicOrder.js'), 'utf8'));
    window.eval(source);
    const configUpdates = [];
    const uiHelper = window.testUiHelper = {};
    window.topicListManager.init({
        elements: { topicListContainer: window.document.getElementById('tabContentTopics') },
        electronAPI,
        chatRepository: { getHistory: async () => [] },
        refs: {
            currentSelectedItemRef: { get: () => item },
            currentTopicIdRef: { get: () => null }
        },
        uiHelper,
        mainRendererFunctions: { updateCurrentItemConfig: config => configUpdates.push(config) },
        topicSelectionReadiness: { isReady: () => true, defer() {} }
    });
    window.topicListManager.setupTopicSearch();
    return { dom, window, list: window.document.getElementById('topicList'), configUpdates };
}

test('a rejected config IPC replaces the loading spinner with an error row', async () => {
    const { dom, window, list } = mountTopicList({
        item: { id: 'agent-a', type: 'agent', name: 'Alice' },
        electronAPI: { getAgentConfig: async () => { throw new Error('config read failed'); } }
    });
    await window.topicListManager.loadTopicList();
    assert.equal(list.querySelector('.loading-spinner-small'), null, 'spinner must not stay up after a rejection');
    assert.match(list.textContent, /config read failed/);
    window.topicListManager.dispose();
    dom.window.close();
});

test('item names and IPC errors render as text, not markup', async () => {
    const hostile = '<img src=x data-injected="name">';
    const { dom, window, list } = mountTopicList({
        item: { id: 'agent-a', type: 'agent', name: hostile },
        electronAPI: { getAgentConfig: async () => ({ error: '<b data-injected="error">boom</b>' }) }
    });
    await window.topicListManager.loadTopicList();
    assert.equal(list.querySelector('[data-injected]'), null, 'no element may be parsed out of a name or error');
    assert.ok(list.textContent.includes(hostile));
    assert.ok(list.textContent.includes('<b data-injected="error">boom</b>'));
    window.topicListManager.dispose();
    dom.window.close();
});

test('typing a search waits for a pause and reloads once', async () => {
    let configCalls = 0;
    let searchCalls = 0;
    const { dom, window, list } = mountTopicList({
        item: { id: 'agent-a', type: 'agent', name: 'Alice' },
        electronAPI: {
            getAgentConfig: async () => {
                configCalls++;
                return { topics: [{ id: 't1', name: 'alpha notes', createdAt: 1 }, { id: 't2', name: 'beta', createdAt: 2 }] };
            },
            searchTopicsByContent: async () => { searchCalls++; return { success: true, matchedTopicIds: [] }; }
        }
    });
    const input = window.document.getElementById('topicSearchInput');
    for (const value of ['a', 'al', 'alp', 'alph', 'alpha']) {
        input.value = value;
        input.dispatchEvent(new window.Event('input', { bubbles: true }));
    }
    assert.equal(configCalls, 0, 'no IPC per keystroke');
    await wait(300);
    assert.equal(configCalls, 1, 'one reload after typing stops');
    assert.equal(searchCalls, 1, 'one content search for the final query');
    // IO completion schedules a separate rendering frame. Under parallel
    // suites the 300ms debounce wait can finish before that frame runs.
    for (let attempt = 0; attempt < 100 && !list.querySelector('.topic-item'); attempt++) await wait(10);
    assert.deepEqual([...list.querySelectorAll('.topic-item')].map(li => li.dataset.topicId), ['t1']);
    window.topicListManager.dispose();
    dom.window.close();
});

test('Enter searches at once and cancels the pending debounced reload', async () => {
    let configCalls = 0;
    const { dom, window } = mountTopicList({
        item: { id: 'agent-a', type: 'agent', name: 'Alice' },
        electronAPI: {
            getAgentConfig: async () => { configCalls++; return { topics: [] }; },
            searchTopicsByContent: async () => ({ success: true, matchedTopicIds: [] })
        }
    });
    const input = window.document.getElementById('topicSearchInput');
    input.value = 'x';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await wait(0);
    assert.equal(configCalls, 1);
    await wait(300);
    assert.equal(configCalls, 1, 'the earlier keystroke must not reload again');
    window.topicListManager.dispose();
    dom.window.close();
});

test('Enter that confirms an input method candidate does not reload the topic list', async () => {
    let configCalls = 0;
    const { dom, window } = mountTopicList({
        item: { id: 'agent-a', type: 'agent', name: 'Alice' },
        electronAPI: {
            getAgentConfig: async () => { configCalls++; return { topics: [] }; },
            searchTopicsByContent: async () => ({ success: true, matchedTopicIds: [] })
        }
    });
    const input = window.document.getElementById('topicSearchInput');
    input.value = 'hua';
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229, bubbles: true }));
    await wait(0);
    assert.equal(configCalls, 0);
    window.topicListManager.dispose();
    dom.window.close();
});

test('classification lifecycle freezes only the matching sidebar and reads it once at settlement', async t => {
    const item = { id: 'agent-a', type: 'agent', name: 'Alice' };
    let ownerChanged, resolveSnapshot;
    const snapshot = new Promise(resolve => { resolveSnapshot = resolve; });
    const reads = [];
    const { dom, window, list } = mountTopicList({ item, electronAPI: {
        onTopicLibraryOwnerChanged: callback => { ownerChanged = callback; },
        getTopicLibraryClassificationActivity: () => snapshot,
        getAgentConfig: async id => { reads.push(id); return { topics: [] }; }
    } });
    t.after(() => { window.topicListManager.dispose(); dom.window.close(); });
    const load = () => window.topicListManager.loadTopicList();
    const activity = { kind: 'classification-activity', id: 'job-a', itemId: 'agent-a', itemType: 'agent' };
    await load();
    ownerChanged({ ...activity, active: true });
    resolveSnapshot(null);
    const card = list.querySelector('.topic-classification-card');
    assert.match(card.textContent, /分类中/);
    assert.equal(window.document.querySelector('.topics-header').inert, true);
    for (let i = 0; i < 5; i++) await load();
    assert.equal(list.firstElementChild, card);
    assert.deepEqual(reads, ['agent-a']);
    item.id = 'agent-b';
    await load();
    assert.equal(list.querySelector('.topic-classification-card'), null);
    assert.equal(window.document.querySelector('.topics-header').inert, false);
    item.id = 'agent-a';
    await load();
    assert.ok(list.querySelector('.topic-classification-card'));
    ownerChanged({ ...activity, id: 'old-job', active: false });
    assert.ok(list.querySelector('.topic-classification-card'));
    ownerChanged({ ...activity, active: false });
    await wait(0);
    assert.equal(list.querySelector('.topic-classification-card'), null);
    assert.deepEqual(reads, ['agent-a', 'agent-b', 'agent-a']);
});

test('确认删除话题后立即收起该行；没删成就放回并提示', async t => {
    const item = { id: 'agent-a', type: 'agent', name: 'Alice' };
    let topics = ['t1', 't2', 't3'].map((id, i) => ({ id, name: id, createdAt: i + 1 }));
    let outcome;
    const { dom, window, list } = mountTopicList({ item, electronAPI: {
        getAgentConfig: async () => ({ id: 'agent-a', topics: structuredClone(topics) }),
        deleteTopic: () => new Promise(resolve => { outcome = resolve; }),
    } });
    t.after(() => { window.topicListManager.dispose(); dom.window.close(); });
    const notices = [];
    window.testUiHelper.showConfirmDialog = async () => true;
    window.testUiHelper.showToastNotification = message => notices.push(message);
    const shown = async expected => {
        const ids = () => [...list.querySelectorAll('.topic-item')].map(li => li.dataset.topicId).sort().join();
        for (let i = 0; i < 100 && ids() !== expected; i++) await wait(10);
        assert.equal(ids(), expected);
    };
    const remove = async id => {
        outcome = null;
        list.querySelector(`[data-topic-id="${id}"]`).dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        let option;
        for (let i = 0; i < 100 && !option; i++) {
            await wait(5);
            option = [...window.document.querySelectorAll('.context-menu-item')].find(node => node.textContent.includes('删除此话题'));
        }
        option.click();
        for (let i = 0; i < 100 && !outcome; i++) await wait(5);
    };
    await window.topicListManager.loadTopicList();
    await shown('t1,t2,t3');
    await remove('t2');
    await shown('t1,t3');
    await window.topicListManager.loadTopicList(); // 还没删完时重读列表也不会冒出来
    await shown('t1,t3');
    outcome({ success: false, error: '文件被占用' });
    await shown('t1,t2,t3');
    assert.match(notices.at(-1), /失败: 文件被占用/);

    await remove('t2');
    topics = topics.filter(topic => topic.id !== 't2');
    outcome({ success: true, remainingTopics: topics });
    await wait(50);
    await shown('t1,t3');
});
