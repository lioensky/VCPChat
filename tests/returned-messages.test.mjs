// 停止时没入场的用户消息：主进程记账 → 窗口放回输入框或原话题草稿 → 签收。切话题、刷新、签收失败都不丢。
import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createReturnedMessageReceiver } from '../modules/renderer/returnedMessages.js';
import { createMainChatDraftOwner } from '../modules/renderer/mainChatDraftOwner.js';

const require = createRequire(import.meta.url);
const fs = require('fs-extra');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
const { createTopicMessageAdmissionHost } = require('../modules/services/topicMessageAdmissionHost');
const { createComposerDraftStore } = require('../modules/services/composerDraftStore');
const preload = require('../preloads/api/chat.js').api;

const scope = { itemType: 'group', itemId: 'a', topicId: 't' };
const until = async check => {
    for (const deadline = Date.now() + 5000; !check();) {
        assert.ok(Date.now() < deadline, '等待超时');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
};
const user = id => ({ id, role: 'user', content: id });

async function application(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-returned-'));
    const historyQueue = new HistoryMutationQueue({ userDataDir: path.join(root, 'UserData') });
    await fs.outputJson(historyQueue.getHistoryPath('a', 't'), []);
    const handlers = new Map();
    const ipcMain = { handle: (name, fn) => handlers.set(name, fn), removeHandler: name => handlers.delete(name) };
    const drafts = createComposerDraftStore({ appDataRoot: root });
    let contents = null, host;
    const start = async () => {
        host = await createTopicMessageAdmissionHost({ appDataRoot: root, historyQueue, validate: async () => {}, ipcMain,
            getMainWindow: () => contents && { isDestroyed: () => false, webContents: contents }, logger: { warn() {}, error() {} } });
    };
    await start();
    t.after(async () => { await host.dispose(); await historyQueue.dispose(); await fs.remove(root); });
    /** 一份窗口文档；deaf：还没处理任何推送就被刷新掉。 */
    async function page(topicId, { deaf = false } = {}) {
        const listeners = new Map();
        contents = { id: 1, isDestroyed: () => false, on() {}, once() {}, removeListener() {}, send: (name, payload) => { if (!deaf) listeners.get(name)?.(structuredClone(payload)); } };
        const invoke = (name, ...args) => Promise.resolve(handlers.get(name)({ sender: contents }, ...structuredClone(args)));
        const pick = name => preload[name].build({ ipcRenderer: { invoke, on: (channel, fn) => listeners.set(channel, payload => fn({}, payload)), removeListener() {} } });
        const input = { value: '' };
        let topic = topicId;
        const chatAPI = { takeComposerDrafts: async () => drafts.takePersisted(), patchComposerDrafts: patch => drafts.applyPatch(patch),
            onTopicAdmissionReturned: pick('onTopicAdmissionReturned'), topicAdmissionListReturned: pick('topicAdmissionListReturned'),
            topicAdmissionConfirmReturned: pick('topicAdmissionConfirmReturned') };
        const owner = createMainChatDraftOwner({ inputElement: input, chatAPI, windowRef: null, topicIdRef: { get: () => topic },
            selectedItemRef: { get: () => ({ type: scope.itemType, id: 'a' }) } });
        await owner.hydrate();
        const receiver = createReturnedMessageReceiver({ api: chatAPI, flush: owner.flushChanges, restore(messages, target) {
            const text = messages.map(message => message.content).join('\n');
            if (!owner.updateInactiveDraft(target, draft => ({ text: text + draft.text, attachments: [] }))) input.value = text + input.value;
        } });
        if (!deaf) await receiver.refresh();
        return { input, owner, switchTo(next) { topic = next; owner.syncScope(); } };
    }
    return { page, get service() { return host.service; }, async restart() { await host.dispose(); await start(); } };
}

for (const moment of ['留在原话题', '切到别的话题', '回执前刷新', '停止后退出应用']) {
    test(`停止后的排队消息交还：${moment}`, async t => {
        const app = await application(t);
        const { service } = app;
        let page = await app.page('t', { deaf: ['回执前刷新', '停止后退出应用'].includes(moment) });
        await service.acquire(scope, 'round-1');
        await service.submit({ scope, message: user('排队一'), triggerPolicy: 'reply' });
        await service.submit({ scope, message: user('排队二'), triggerPolicy: 'reply' });
        if (moment === '切到别的话题') { page.switchTo('other'); page.input.value = '别处正在写'; }
        await service.cancelPending(scope);
        if (moment === '停止后退出应用') await app.restart();
        if (moment === '回执前刷新' || moment === '停止后退出应用') page = await app.page('t');
        await until(() => !app.service.returned.length);
        if (moment === '切到别的话题') {
            assert.equal(page.input.value, '别处正在写');
            page.switchTo('t');
        }
        assert.equal(page.input.value, '排队一\n排队二');
        page = await app.page('t');
        assert.equal(page.input.value, '排队一\n排队二', '刷新后草稿仍在，不重复放回');
    });
}

test('签收没送到时会再发一次，同一份文档不重复放回；放回失败不签收', async () => {
    const restored = [], confirmed = [], errors = [];
    let push, online = false, broken = true;
    const receiver = createReturnedMessageReceiver({
        api: {
            onTopicAdmissionReturned: callback => { push = callback; return () => {}; },
            topicAdmissionConfirmReturned: async ids => { confirmed.push(ids); return { success: online, error: '主进程忙' }; },
        },
        restore: (messages, target) => {
            if (broken) throw new Error('输入框还没就绪');
            restored.push([target.topicId, messages.map(message => message.id)]);
        },
        flush() {}, reportError: (...args) => errors.push(args),
    });
    const batch = [{ entryId: '1', scope, message: user('a') }, { entryId: '2', scope: { ...scope, topicId: 'u' }, message: user('b') },
        { entryId: '3', scope, message: user('c') }];
    await push(batch);
    assert.deepEqual([errors.length, confirmed], [1, []]);
    broken = false;
    await push(batch);
    assert.equal(errors.length, 2);
    online = true;
    await push(batch);
    assert.deepEqual(restored, [['t', ['a', 'c']], ['u', ['b']]]);
    assert.deepEqual(confirmed, [['1', '2', '3'], ['1', '2', '3']]);
    receiver.dispose();
});
