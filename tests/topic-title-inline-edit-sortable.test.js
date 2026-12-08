const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '..');
const sortableSource = fs.readFileSync(path.join(root, 'vendor/Sortable.min.js'), 'utf8');
const topicListSource = fs.readFileSync(path.join(root, 'modules/topicListManager.js'), 'utf8');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function mountTopicsWithSortable() {
    const dom = new JSDOM(`<!doctype html><html><body>
        <section id="tabContentTopics">
            <div class="topics-header"><input type="text" id="topicSearchInput"></div>
            <ul id="topicList" class="topic-list"></ul>
        </section>
    </body></html>`, {
        url: 'https://vcpchat.local/main.html',
        runScripts: 'outside-only',
        pretendToBeVisual: true,
    });
    const { window } = dom;
    window.requestAnimationFrame = callback => setTimeout(callback, 0);
    window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
    const topicOrderPath = path.join(root, 'modules/shared/topicOrder.js');
    if (fs.existsSync(topicOrderPath)) {
        window.eval(fs.readFileSync(topicOrderPath, 'utf8'));
    }
    window.eval(sortableSource);
    window.eval(topicListSource);

    const selected = [];
    const savedTitles = [];
    const agentConfig = {
        id: 'agent-a',
        topics: [
            { id: 't1', name: '第一条话题标题', createdAt: 1 },
            { id: 't2', name: '第二条话题标题', createdAt: 2 },
        ],
    };

    window.topicListManager.init({
        elements: { topicListContainer: window.document.getElementById('tabContentTopics') },
        electronAPI: {
            getAgentConfig: async () => agentConfig,
            saveAgentTopicTitle: async (itemId, topicId, newTitle) => {
                savedTitles.push({ itemId, topicId, newTitle });
                return { success: true };
            },
        },
        chatRepository: { getHistory: async () => [] },
        refs: {
            currentSelectedItemRef: { get: () => ({ id: 'agent-a', type: 'agent', name: 'Nova' }) },
            currentTopicIdRef: { get: () => 't1' },
        },
        uiHelper: { showToastNotification() {} },
        mainRendererFunctions: {
            updateCurrentItemConfig() {},
            selectTopic: id => { selected.push(id); },
        },
        topicSelectionReadiness: { isReady: () => true, defer() {} },
    });

    await window.topicListManager.loadTopicList();
    await wait(25);
    return { dom, window, doc: window.document, selected, savedTitles };
}

test('inline topic title editing filters Sortable drag and blocks accidental row click selection', async t => {
    const { dom, window, doc, selected, savedTitles } = await mountTopicsWithSortable();
    t.after(() => {
        window.topicListManager.dispose();
        dom.window.close();
    });

    const topicList = doc.getElementById('topicList');
    const sortable = topicList.sortableInstance;
    assert.ok(sortable, 'Sortable should initialize on #topicList');

    let filterEvents = 0;
    let chooseEvents = 0;
    sortable.options.onFilter = () => { filterEvents++; };
    sortable.options.onChoose = () => { chooseEvents++; };

    const inactiveRow = doc.querySelector('.topic-item[data-topic-id="t2"]');
    const activeRow = doc.querySelector('.topic-item[data-topic-id="t1"]');
    assert.ok(inactiveRow && activeRow);

    const downEventType = sortable.options.supportPointer ? 'pointerdown' : 'mousedown';
    const upEventType = sortable.options.supportPointer ? 'pointerup' : 'mouseup';

    // Non-editing topic row remains draggable via Sortable
    const downOnNormalRow = new window.MouseEvent(downEventType, {
        bubbles: true,
        cancelable: true,
        button: 0,
    });
    activeRow.querySelector('.topic-title-display').dispatchEvent(downOnNormalRow);
    assert.equal(filterEvents, 0, 'non-editing row must not be filtered');
    assert.equal(chooseEvents, 1, 'non-editing row should remain draggable');
    assert.equal(activeRow.draggable, true, 'non-editing row becomes draggable on press');
    doc.dispatchEvent(new window.MouseEvent(upEventType, { bubbles: true, cancelable: true, button: 0 }));

    // Open context menu on inactiveRow and click "编辑话题标题"
    inactiveRow.dispatchEvent(new window.MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 40,
        clientY: 40,
    }));
    const menu = doc.getElementById('topicContextMenu');
    assert.ok(menu, 'context menu should open');
    const editOption = [...menu.querySelectorAll('.context-menu-item')]
        .find(el => el.textContent.includes('编辑话题标题'));
    assert.ok(editOption, 'edit title menu item should exist');
    editOption.click();

    assert.equal(inactiveRow.classList.contains('topic-item-editing'), true);
    const wrapper = inactiveRow.querySelector('.topic-title-edit-wrapper');
    const input = inactiveRow.querySelector('.topic-title-edit-input');
    const confirmBtn = inactiveRow.querySelector('.topic-title-edit-confirm');
    assert.ok(wrapper && input && confirmBtn);

    // pointerdown/mousedown on input must be filtered by Sortable with preventOnFilter: false (never calls preventDefault or sets draggable)
    const downOnInput = new window.MouseEvent(downEventType, {
        bubbles: true,
        cancelable: true,
        button: 0,
    });
    input.dispatchEvent(downOnInput);
    assert.equal(filterEvents, 1, 'Sortable must filter pointerdown inside the title edit input');
    assert.equal(downOnInput.defaultPrevented, false, 'preventOnFilter:false must preserve native input text selection');
    assert.equal(inactiveRow.draggable, false, 'editing topic row must not become HTML5 draggable');

    // pointerdown/mousedown on the editing row container around input must also be filtered
    const downOnEditingRow = new window.MouseEvent(downEventType, {
        bubbles: true,
        cancelable: true,
        button: 0,
    });
    inactiveRow.dispatchEvent(downOnEditingRow);
    assert.equal(filterEvents, 2, 'Sortable must filter pointerdown anywhere inside the editing topic row');
    assert.equal(downOnEditingRow.defaultPrevented, false);
    assert.equal(inactiveRow.draggable, false);

    // Releasing mouse / clicking on wrapper or editing row must not switch topic and wipe the input
    wrapper.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    inactiveRow.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    await wait(10);
    assert.deepEqual(selected, [], 'clicking while editing must not navigate away from the active topic');

    // Confirm edit restores non-editing state and saves title
    input.value = '修改后的话题标题';
    confirmBtn.click();
    await wait(10);

    assert.equal(savedTitles.length, 1);
    assert.equal(savedTitles[0].newTitle, '修改后的话题标题');
    assert.equal(inactiveRow.classList.contains('topic-item-editing'), false);
    assert.equal(inactiveRow.querySelector('.topic-title-edit-wrapper'), null);
    assert.equal(inactiveRow.querySelector('.topic-title-display').textContent, '修改后的话题标题');

    // After edit finishes, clicking the inactive row selects it again
    inactiveRow.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    await wait(10);
    assert.deepEqual(selected, ['t2']);

    // Cancel path (Escape) also cleans up .topic-item-editing and restores Sortable dragability
    activeRow.dispatchEvent(new window.MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 40,
        clientY: 40,
    }));
    const menu2 = doc.getElementById('topicContextMenu');
    const editOption2 = [...menu2.querySelectorAll('.context-menu-item')]
        .find(el => el.textContent.includes('编辑话题标题'));
    editOption2.click();
    assert.equal(activeRow.classList.contains('topic-item-editing'), true);
    const input2 = activeRow.querySelector('.topic-title-edit-input');
    input2.value = '未保存的草稿';
    input2.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(activeRow.classList.contains('topic-item-editing'), false);
    assert.equal(activeRow.querySelector('.topic-title-edit-wrapper'), null);
    assert.equal(activeRow.querySelector('.topic-title-display').textContent, '第一条话题标题');
});
