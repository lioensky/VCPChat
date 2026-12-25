import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createUnsavedReplyRecovery } from '../modules/renderer/unsavedReplyRecovery.js';

test('retry after topic navigation commits only the failed terminal', async () => {
    const dom = new JSDOM('<main></main>');
    const root = dom.window.document.querySelector('main');
    let topic = 'one';
    const calls = [];
    const recovery = createUnsavedReplyRecovery(root, {
        getSelection: () => ({ id: 'agent' }), getTopicId: () => topic,
        historyPersistence: { commit: async p => { calls.push(p); } },
    });
    const redraw = async () => {
        root.replaceChildren(dom.window.document.createTextNode(''));
        await new Promise(resolve => setTimeout(resolve, 0));
    };
    const message = { id: 'm', role: 'assistant', content: '<b>terminal</b>' };
    const context = { agentId: 'agent', topicId: 'one' };
    try {
        recovery.retain({ context, messageId: 'm', history: [{ id: 'other' }, message] }, Error('write failed'));
        topic = 'two';
        await redraw();
        assert.equal(root.textContent, '');
        topic = 'one';
        await redraw();
        assert.match(root.textContent, /<b>terminal/);
        const button = root.querySelector('button');
        button.click();
        button.click();
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.equal(calls.length, 1);
        assert.deepEqual(calls[0].history, [message]);
        assert.deepEqual(calls[0].context, context);
        assert.equal(root.querySelector('button'), null);
        assert.equal(recovery.has(context, 'm'), false);
    } finally { recovery.dispose(); dom.window.close(); }
});

test('宿主自动补存成功后清掉未保存标记', () => {
    const dom = new JSDOM('<main><div class="message-item" data-message-id="m"></div></main>');
    const root = dom.window.document.querySelector('main');
    const recovery = createUnsavedReplyRecovery(root, { getSelection: () => ({ id: 'agent' }), getTopicId: () => 'one' });
    const context = { agentId: 'agent', topicId: 'one' };
    try {
        recovery.retain({ context, messageId: 'm', history: [{ id: 'm', role: 'assistant', content: '答' }] }, Error('磁盘已满'));
        assert.equal(root.firstChild.dataset.vcpPersistenceState, 'unsaved');
        recovery.settle(context, 'm');
        assert.equal(root.querySelector('button'), null);
        assert.equal(root.firstChild.dataset.vcpPersistenceState, 'saved');
        assert.equal(recovery.has(context, 'm'), false);
    } finally { recovery.dispose(); dom.window.close(); }
});

test('删掉没存上的回复：气泡和提示都不再回来', async () => {
    const dom = new JSDOM('<main><div class="message-item" data-message-id="m"></div></main>');
    const root = dom.window.document.querySelector('main');
    const recovery = createUnsavedReplyRecovery(root, { getSelection: () => ({ id: 'agent' }), getTopicId: () => 'one' });
    const context = { agentId: 'agent', topicId: 'one', admissionToken: 'k' };
    try {
        recovery.retain({ context, messageId: 'm', history: [{ id: 'm', role: 'assistant', content: '答' }] }, Error('磁盘已满'));
        assert.equal(recovery.discard('别的'), null);
        root.firstChild.remove();
        assert.deepEqual(recovery.discard('m'), context);
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.equal(root.children.length, 0);
    } finally { recovery.dispose(); dom.window.close(); }
});

test('群聊没存上：气泡里提示保存失败，没有重试按钮；存上后提示消失', async () => {
    const dom = new JSDOM('<main><div class="message-item" data-message-id="m"></div></main>');
    const root = dom.window.document.querySelector('main');
    const recovery = createUnsavedReplyRecovery(root, { getSelection: () => ({ id: 'g1' }), getTopicId: () => 'one' });
    const context = { groupId: 'g1', agentId: 'a1', topicId: 'one', isGroupMessage: true };
    try {
        recovery.note(context, 'm');
        assert.equal(root.querySelector('[role=status]').textContent, '保存失败');
        assert.equal(root.querySelector('button'), null);
        root.firstChild.remove();
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.equal(root.children.length, 0, '气泡没了就不再补画');
        root.innerHTML = '<div class="message-item" data-message-id="m"></div>';
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.ok(root.querySelector('[role=status]'));
        recovery.settle(context, 'm');
        assert.equal(root.querySelector('[role=status]'), null);
        assert.equal(root.firstChild.dataset.vcpPersistenceState, 'saved');
    } finally { recovery.dispose(); dom.window.close(); }
});

test('切回话题时先补画的气泡，等历史画出来后仍排在提问后面、晚来的消息前面', async () => {
    const dom = new JSDOM('<main></main>');
    const root = dom.window.document.querySelector('main');
    const recovery = createUnsavedReplyRecovery(root, { getSelection: () => ({ id: 'agent' }), getTopicId: () => 'one' });
    const settled = () => new Promise(resolve => setTimeout(resolve, 0));
    const paint = (id, timestamp) => {
        const node = Object.assign(dom.window.document.createElement('div'), { className: 'message-item', _vcpMessageModel: { id, timestamp } });
        node.dataset.messageId = id;
        root.append(node);
    };
    try {
        recovery.retain({ context: { agentId: 'agent', topicId: 'one' }, messageId: 'm', history: [{ id: 'm', role: 'assistant', content: '答', timestamp: 5 }] }, Error('磁盘已满'));
        for (const [id, timestamp] of [['u1', 1], ['u2', 4], ['u3', 9]]) { paint(id, timestamp); await settled(); }
        assert.deepEqual([...root.children].map(node => node.dataset.messageId), ['u1', 'u2', 'm', 'u3']);
        assert.equal(root.children[2]._vcpMessageModel.id, 'm', '右键菜单认得出它');
    } finally { recovery.dispose(); dom.window.close(); }
});
