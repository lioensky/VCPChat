import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createSideChatWiring } from '../modules/renderer/sideChatWiring.js';
import { createSurfaceConversation } from '../modules/chat/surfaceConversation.js';
import { coreStub } from './helpers/side-chat-core-stub.mjs';

const settle = async () => { for (let n = 0; n < 20; n++) await new Promise(resolve => setImmediate(resolve)); };

// 真实的接线和侧聊界面，只替换落盘
async function fork(t) {
    const dom = new JSDOM('<!doctype html><div id="mount"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
    const prompts = [], opened = [];
    dom.window.VCPUI = { feedback: { prompt: async options => { prompts.push(options); return null; } } };
    const core = coreStub();
    const chatAPI = {
        ...core.api,
        listSideChatMetadata: async () => ({ success: true, items: [] }),
        createSideChatChild: async () => ({ success: true, topicId: 'child-2' }),
        createSideChatSnapshot: async () => ({ success: true, snapshotId: 'snap', messages: [] }),
        saveSideChatMetadata: async metadata => ({ success: true, metadata }),
    };
    const controller = {
        getSnapshot: () => ({ tabs: [] }), getTabHandle: () => null,
        openTab: async ({ descriptor }) => { opened.push(descriptor); return {}; },
    };
    const wiring = createSideChatWiring({
        doc: dom.window.document, win: dom.window, chatAPI,
        chatRepository: { getHistory: async () => [], saveHistory: async () => ({ success: true }) }, chatManager: {},
        createCoreClient: core.capabilities.createCoreClient,
        uiHelper: { showToastNotification() {} },
        createRenderer(options) {
            const conversation = createSurfaceConversation(options.conversation);
            return { conversation, renderer: { renderHistory: async () => {}, removeMessageById() {} }, dispose() { conversation.dispose(); } };
        },
        selectedItemRef: { get: () => ({ id: 'agent', type: 'agent' }) }, topicIdRef: { get: () => 'parent' },
        historyRef: { get: () => [] }, getController: () => controller,
    });
    const mount = dom.window.document.getElementById('mount');
    const handle = await wiring.provider.mountTab({
        id: 'side', model: 'fixture', contextMode: 'references-only',
        parent: { itemId: 'agent', topicId: 'parent' }, child: { itemId: 'agent', topicId: 'child-1', config: { model: 'fixture' } },
    }, mount);
    t.after(async () => { await handle.dispose(); wiring.dispose(); dom.window.close(); });
    await settle();
    mount.querySelector('.branch-rail-fork').click();
    await settle();
    return { prompts, opened };
}

test('forking a branch creates it at once with a time-based title', async t => {
    const { prompts, opened } = await fork(t);
    assert.equal(prompts.length, 0);
    assert.equal(opened.length, 1);
    assert.match(opened[0].branchTitle, /^分支 /);
});
