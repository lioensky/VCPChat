import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createModelTrajectorySideProvider } from '../modules/ui-system/side-pane/modelTrajectorySideProvider.js';

const fakeTimers = (t) => {
    mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => mock.timers.reset());
};

const msg = (role, text) => ({ role, parts: [{ kind: 'text', text }] });

function manyRecords(count) {
    return Array.from({ length: count }, (_, i) => ({
        id: `call_${i}`,
        requestId: `m${i}`,
        startedAt: 1700000000000 + i * 1000,
        endedAt: 1700000000500 + i * 1000,
        durationMs: 500,
        status: 'completed',
        source: { kind: 'main' },
        model: { modelId: 'm' },
        request: { messages: [msg('system', 'sys'), msg('user', `问题 ${i}`)] },
        response: { text: `回答 ${i}${i === 1 ? ' 独有词' : ''}`, finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } }
    }));
}

const openWindows = [];
after(() => { openWindows.forEach(win => win.close()); });

function makeEnv({ conversation = { item: { id: 'agent1', name: '小助手' }, topicId: 't1' }, recs = [] } = {}) {
    const dom = new JSDOM('<div id="view"></div>', { pretendToBeVisual: true });
    openWindows.push(dom.window);
    const doc = dom.window.document;
    const state = { recs, conversation };
    const api = {
        modelTrajectoryList: async () => ({ success: true, data: { records: state.recs, truncated: false, total: state.recs.length } }),
        modelTrajectoryClear: async () => ({ success: true }),
        modelTrajectoryOpenDirectory: async () => ({ success: true }),
        modelTrajectoryWatch: async () => ({ success: true }),
        modelTrajectoryUnwatch: async () => ({ success: true }),
        onModelTrajectoryChanged: () => () => {}
    };
    const sidePaneController = { openTab: async () => ({ focus() {} }), setVisible() {} };
    const provider = createModelTrajectorySideProvider({
        document: doc,
        api,
        sidePaneController,
        uiHelper: { showToastNotification: () => {} },
        getConversation: () => state.conversation,
        onConversationChange: () => () => {}
    });
    return { dom, doc, provider, view: doc.getElementById('view') };
}

test('syncTrajectoryTurn syncs when sticky at bottom, allows consecutive jumps, and fades highlight 2.5s after wheel scroll', async (t) => {
    fakeTimers(t);
    const recs = manyRecords(4);
    const env = makeEnv({ recs });
    let visible = true;
    const handle = await env.provider.mountTab(
        { id: 'model-trajectory:main' },
        env.view,
        { occurrence: { isVisible: () => visible } }
    );
    try {
        const scroller = env.view.querySelector('.side-traj-scroll');
        const win = env.view.ownerDocument.defaultView;
        let scrolledCalls = 0;
        win.Element.prototype.scrollIntoView = function () {
            scrolledCalls += 1;
            scroller.scrollTop = 200;
            scroller.dispatchEvent(new win.Event('scroll'));
        };
        Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
        Object.defineProperty(scroller, 'scrollHeight', { value: 2000, configurable: true });
        let mockScrollTop = 1600;
        Object.defineProperty(scroller, 'scrollTop', {
            get: () => mockScrollTop,
            set: v => { mockScrollTop = Number(v) || 0; },
            configurable: true
        });
        scroller.dispatchEvent(new win.Event('scroll'));

        const cards = [...env.view.querySelectorAll('.side-traj-call')];
        assert.equal(cards.length, 4);

        const ok1 = env.provider.syncTrajectoryTurn({
            userMessageId: 'u-0',
            assistantIds: [recs[0].requestId],
            conversationKey: 'agent1__t1'
        });
        assert.equal(ok1, true);
        assert.equal(scrolledCalls, 1);
        assert.equal(cards[0].classList.contains('is-sync-highlight'), true);
        assert.equal(cards[0].classList.contains('open'), true);

        env.view.ownerDocument.dispatchEvent(new win.Event('wheel'));
        assert.equal(cards[0].classList.contains('is-sync-highlight'), true);
        mock.timers.tick(2600);
        assert.equal(cards[0].classList.contains('is-sync-highlight'), false);

        const ok2 = env.provider.syncTrajectoryTurn({
            userMessageId: 'u-1',
            assistantIds: [recs[1].requestId],
            conversationKey: 'agent1__t1'
        });
        assert.equal(ok2, true);
        assert.equal(scrolledCalls, 2);
        assert.equal(cards[0].classList.contains('is-sync-highlight'), false);
        assert.equal(cards[1].classList.contains('is-sync-highlight'), true);

        scroller.dispatchEvent(new win.Event('wheel'));
        assert.equal(cards[1].classList.contains('is-sync-highlight'), true);
        mock.timers.tick(2000);
        assert.equal(cards[1].classList.contains('is-sync-highlight'), true);
        mock.timers.tick(600);
        assert.equal(cards[1].classList.contains('is-sync-highlight'), false);

        const blocked = env.provider.syncTrajectoryTurn({
            userMessageId: 'u-2',
            assistantIds: [recs[2].requestId],
            conversationKey: 'agent1__t1'
        });
        assert.equal(blocked, false);
        assert.equal(scrolledCalls, 2);

        scroller.scrollTop = 800;
        scroller.dispatchEvent(new win.Event('scroll'));
        scroller.scrollTop = 1600;
        scroller.dispatchEvent(new win.Event('scroll'));
        visible = false;
        assert.equal(env.provider.syncTrajectoryTurn({ assistantIds: [recs[2].requestId], conversationKey: 'agent1__t1' }), false);
        visible = true;
        assert.equal(env.provider.syncTrajectoryTurn({ assistantIds: [recs[2].requestId], conversationKey: 'agent1__t1' }), true);
        assert.equal(cards[2].classList.contains('is-sync-highlight'), true);
    } finally {
        await handle.dispose();
    }
});
