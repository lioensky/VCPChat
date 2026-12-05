import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createTopicScrollMemory, scopeKeyFor } from '../modules/ui-system/topic-scroll-memory.js';

function createMemoryStorage() {
    const store = new Map();
    return {
        getItem: key => (store.has(key) ? store.get(key) : null),
        setItem: (key, val) => store.set(key, String(val)),
        removeItem: key => store.delete(key),
        dump: () => Object.fromEntries(store.entries()),
    };
}

function setupMemoryTestEnv({ viewportHeight = 800, itemHeight = 200, count = 20 } = {}) {
    const dom = new JSDOM(
        `<!doctype html><html><body>
            <div class="chat-messages-container"><div id="chatMessages"></div></div>
            <div class="chat-input-actions">
                <button id="quickNewTopicBtn" type="button"></button>
                <button id="optimizeInputBtn" class="chat-optimize-button" hidden type="button"></button>
                <button id="sendMessageBtn" class="chat-send-button" type="button"></button>
            </div>
            <textarea id="messageInput"></textarea>
        </body></html>`,
        { url: 'https://vcpchat.local/', pretendToBeVisual: true }
    );
    const { document, window } = dom.window;
    const scroller = document.querySelector('.chat-messages-container');
    const messagesRoot = document.getElementById('chatMessages');
    const input = document.getElementById('messageInput');

    const heights = new Map();
    for (let i = 0; i < count; i += 1) {
        const el = document.createElement('div');
        el.className = 'message-item';
        el.dataset.messageId = `m_${i}`;
        heights.set(`m_${i}`, itemHeight);
        messagesRoot.appendChild(el);
    }

    let scrollTop = 0;
    let followBottom = true;
    const resizeObservers = [];
    class FakeResizeObserver {
        constructor(cb) {
            this.cb = cb;
            this.disconnected = false;
            resizeObservers.push(this);
        }
        observe() {}
        disconnect() { this.disconnected = true; }
        trigger() { if (!this.disconnected) this.cb([], this); }
    }
    window.ResizeObserver = FakeResizeObserver;
    const origRAF = globalThis.requestAnimationFrame;
    const origCAF = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = cb => setTimeout(() => cb(Date.now()), 0);
    globalThis.cancelAnimationFrame = id => clearTimeout(id);

    const getTotalHeight = () => {
        let total = 0;
        for (const el of messagesRoot.querySelectorAll(':scope > .message-item')) {
            total += heights.get(el.dataset.messageId) ?? itemHeight;
        }
        return total;
    };

    Object.defineProperty(scroller, 'clientHeight', { get: () => viewportHeight, configurable: true });
    Object.defineProperty(scroller, 'scrollHeight', { get: () => getTotalHeight(), configurable: true });
    Object.defineProperty(scroller, 'scrollTop', {
        get: () => scrollTop,
        set: (next) => {
            const max = Math.max(0, getTotalHeight() - viewportHeight);
            scrollTop = Math.max(0, Math.min(max, Number(next) || 0));
        },
        configurable: true,
    });
    scroller.scrollTo = ({ top }) => { scroller.scrollTop = top; };
    scroller.getBoundingClientRect = () => ({ top: 0, bottom: viewportHeight, height: viewportHeight });

    const origGetRect = window.HTMLElement.prototype.getBoundingClientRect;
    window.HTMLElement.prototype.getBoundingClientRect = function() {
        if (this.classList?.contains('message-item') && this.parentElement === messagesRoot) {
            let y = 0;
            for (const el of messagesRoot.querySelectorAll(':scope > .message-item')) {
                const h = heights.get(el.dataset.messageId) ?? itemHeight;
                if (el === this) {
                    const top = y - scrollTop;
                    return { top, bottom: top + h, height: h };
                }
                y += h;
            }
        }
        return origGetRect.call(this);
    };

    const uiHelper = {
        captureChatScrollFollow: () => ({
            followBottom,
            distanceFromBottom: Math.max(0, getTotalHeight() - scrollTop - viewportHeight),
        }),
        releaseChatScrollFollow: () => {
            followBottom = false;
            scroller.dispatchEvent(new window.CustomEvent('vcp-chat-follow-change', { detail: { followBottom: false } }));
        },
    };

    return {
        dom,
        document,
        window,
        scroller,
        messagesRoot,
        input,
        heights,
        uiHelper,
        resizeObservers,
        getScrollTop: () => scrollTop,
        setScrollTop: (val) => { scrollTop = val; },
        getFollowBottom: () => followBottom,
        setFollowBottom: (val) => {
            followBottom = Boolean(val);
            scroller.dispatchEvent(new window.CustomEvent('vcp-chat-follow-change', { detail: { followBottom } }));
        },
        cleanup: () => {
            globalThis.requestAnimationFrame = origRAF;
            globalThis.cancelAnimationFrame = origCAF;
            dom.window.close();
        },
    };
}

test('pre-existing topics default OFF; new topics inherit globalDefault; toggle button & whitelist work cleanly', () => {
    const env = setupMemoryTestEnv();
    const storage = createMemoryStorage();
    let currentScope = { itemType: 'agent', itemId: 'nova', topicId: 'old_topic' };
    let globalDefault = false;

    const mem = createTopicScrollMemory({
        document: env.document,
        messagesRoot: env.messagesRoot,
        scroller: env.scroller,
        uiHelper: env.uiHelper,
        storage,
        getCurrentScope: () => currentScope,
        getGlobalDefault: () => globalDefault,
    });
    try {
        mem.mount();
        const btn = env.document.getElementById('topicScrollToggleBtn');
        assert.ok(btn, 'toggle button must mount before #sendMessageBtn');
        assert.equal(btn.nextElementSibling?.id, 'sendMessageBtn');
        assert.equal(mem.isTopicEnabled(currentScope), false);
        assert.equal(btn.classList.contains('is-enabled'), false);

        // New topic created while globalDefault=false writes 0 bytes & stays OFF
        mem.onTopicCreated({ itemType: 'agent', itemId: 'nova', topicId: 'new_off' });
        assert.equal(mem.isTopicEnabled({ itemType: 'agent', itemId: 'nova', topicId: 'new_off' }), false);
        assert.deepEqual(storage.dump(), {});

        // New topic created while globalDefault=true inherits ON explicitly
        globalDefault = true;
        mem.onTopicCreated({ itemType: 'agent', itemId: 'nova', topicId: 'new_on' });
        assert.equal(mem.isTopicEnabled({ itemType: 'agent', itemId: 'nova', topicId: 'new_on' }), true);
        // Flipping globalDefault back to false must NOT flip already-created new_on
        globalDefault = false;
        assert.equal(mem.isTopicEnabled({ itemType: 'agent', itemId: 'nova', topicId: 'new_on' }), true);
        // Old topic stays OFF until user toggles it
        assert.equal(mem.isTopicEnabled(currentScope), false);

        // Clicking toggle button while scrolled up turns ON & immediately captures anchor
        env.setFollowBottom(false);
        env.setScrollTop(1040); // m_5 top = 1000 - 1040 = -40
        btn.click();
        assert.equal(mem.isTopicEnabled(currentScope), true);
        assert.equal(btn.classList.contains('is-enabled'), true);
        assert.equal(btn.getAttribute('aria-pressed'), 'true');
        const anchor = mem.getAnchorForScope(currentScope);
        assert.equal(anchor.messageId, 'm_5');
        assert.equal(anchor.offset, -40);

        // Toggling OFF deletes from whitelist and clears anchor
        btn.click();
        assert.equal(mem.isTopicEnabled(currentScope), false);
        assert.equal(mem.getAnchorForScope(currentScope), null);
    } finally {
        mem.dispose();
        env.cleanup();
    }
});

test('saves on beforeViewportLeave, restores on vcp:history-render-settled, and holds across async resize until user acts', async () => {
    const env = setupMemoryTestEnv();
    const storage = createMemoryStorage();
    let currentScope = { itemType: 'agent', itemId: 'nova', topicId: 'topic_a' };

    const mem = createTopicScrollMemory({
        document: env.document,
        messagesRoot: env.messagesRoot,
        scroller: env.scroller,
        uiHelper: env.uiHelper,
        storage,
        getCurrentScope: () => currentScope,
        getGlobalDefault: () => false,
        holdDurationMs: 500,
    });
    try {
        mem.mount();
        mem.setTopicEnabled(currentScope, true);
        env.setFollowBottom(false);
        env.setScrollTop(1435); // m_7 top = 1400 - 1435 = -35

        // Leave topic_a for topic_b
        mem.onBeforeViewportLeave(currentScope);
        const saved = mem.getAnchorForScope({ itemType: 'agent', itemId: 'nova', topicId: 'topic_a' });
        assert.equal(saved.messageId, 'm_7');
        assert.equal(saved.offset, -35);

        // Simulate unrevealed fast switch out of topic_b (preparing state must NOT overwrite)
        currentScope = { itemType: 'agent', itemId: 'nova', topicId: 'topic_b' };
        mem.setTopicEnabled(currentScope, true);
        mem.onSelectionIntent({ item: { id: 'nova', type: 'agent' }, topicId: 'topic_b' });
        env.messagesRoot.dataset.vcpHistoryPresentation = 'preparing';
        env.setScrollTop(0);
        mem.onBeforeViewportLeave(currentScope);
        assert.equal(mem.getAnchorForScope(currentScope), null);

        // Switch back to topic_a: renderHistory puts scroll at bottom first, then settles
        delete env.messagesRoot.dataset.vcpHistoryPresentation;
        currentScope = { itemType: 'agent', itemId: 'nova', topicId: 'topic_a' };
        mem.onSelectionIntent({ item: { id: 'nova', type: 'agent' }, topicId: 'topic_a' });
        env.setFollowBottom(true);
        env.setScrollTop(20 * 200 - 800);
        env.messagesRoot.dispatchEvent(new env.window.Event('vcp:history-render-settled'));

        assert.equal(env.getFollowBottom(), false);
        assert.equal(env.getScrollTop(), 1435);

        // Upstream image / cold-shell wakeup grows m_2 from 200 -> 450 & fires scroll compensation;
        // 1200ms hold must NOT break on programmatic/offscreen scroll event and must re-pin m_7 at -35
        env.heights.set('m_2', 450);
        env.scroller.scrollTop = 1450;
        env.scroller.dispatchEvent(new env.window.Event('scroll'));
        for (const obs of env.resizeObservers) obs.trigger();
        await new Promise(r => setTimeout(r, 25));
        assert.equal(env.getScrollTop(), 1435 + 250);

        // User wheel immediately releases hold
        env.scroller.dispatchEvent(new env.window.Event('wheel'));
        env.heights.set('m_2', 700);
        for (const obs of env.resizeObservers) obs.trigger();
        await new Promise(r => setTimeout(r, 25));
        assert.equal(env.getScrollTop(), 1435 + 250);
    } finally {
        mem.dispose();
        env.cleanup();
    }
});

test('typing in textarea does NOT cancel pending restore, whereas onUserMessageSent / wheel / skipScrollRestore DO cancel', () => {
    const env = setupMemoryTestEnv();
    const storage = createMemoryStorage();
    let currentScope = { itemType: 'agent', itemId: 'nova', topicId: 'topic_1' };

    const mem = createTopicScrollMemory({
        document: env.document,
        messagesRoot: env.messagesRoot,
        scroller: env.scroller,
        uiHelper: env.uiHelper,
        storage,
        getCurrentScope: () => currentScope,
    });
    try {
        mem.mount();
        mem.setTopicEnabled(currentScope, true);
        env.setFollowBottom(false);
        env.setScrollTop(1000);
        mem.onBeforeViewportLeave(currentScope);

        // 1. Typing in textarea while waiting for settled must NOT cancel restore
        mem.onSelectionIntent({ item: { id: 'nova', type: 'agent' }, topicId: 'topic_1' });
        env.setFollowBottom(true);
        env.setScrollTop(3200);
        env.input.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'a', bubbles: true }));
        env.messagesRoot.dispatchEvent(new env.window.Event('vcp:history-render-settled'));
        assert.equal(env.getScrollTop(), 1000);

        // 2. Sending a message while waiting for settled MUST cancel restore & clear old anchor
        mem.onSelectionIntent({ item: { id: 'nova', type: 'agent' }, topicId: 'topic_1' });
        env.setFollowBottom(true);
        env.setScrollTop(3200);
        mem.onUserMessageSent(currentScope);
        env.messagesRoot.dispatchEvent(new env.window.Event('vcp:history-render-settled'));
        assert.equal(env.getScrollTop(), 3200);
        assert.equal(mem.getAnchorForScope(currentScope), null);

        // 3. Re-save then check skipScrollRestore (search jump)
        env.setFollowBottom(false);
        env.setScrollTop(1000);
        mem.onBeforeViewportLeave(currentScope);
        mem.onSelectionIntent({ item: { id: 'nova', type: 'agent' }, topicId: 'topic_1', skipScrollRestore: true });
        env.setFollowBottom(true);
        env.setScrollTop(3200);
        env.messagesRoot.dispatchEvent(new env.window.Event('vcp:history-render-settled'));
        assert.equal(env.getScrollTop(), 3200);
    } finally {
        mem.dispose();
        env.cleanup();
    }
});

test('empty topic latches via onSelectionChange, bulkSetTopicsEnabled / importLegacyAnchors / deleteTopics & deleteItem work', () => {
    const env = setupMemoryTestEnv();
    const storage = createMemoryStorage();
    let currentScope = { itemType: 'agent', itemId: 'nova', topicId: 'empty_t' };

    const mem = createTopicScrollMemory({
        document: env.document,
        messagesRoot: env.messagesRoot,
        scroller: env.scroller,
        uiHelper: env.uiHelper,
        storage,
        getCurrentScope: () => currentScope,
        getGlobalDefault: () => true,
        maxAnchors: 3,
    });
    try {
        mem.mount();
        mem.onTopicCreated(currentScope);
        mem.onSelectionChange({ item: { id: 'nova', type: 'agent' }, topicId: 'empty_t' });
        // Now user writes & scrolls in that formerly empty topic, then leaves
        env.setFollowBottom(false);
        env.setScrollTop(820);
        mem.onBeforeViewportLeave(currentScope);
        assert.equal(mem.getAnchorForScope(currentScope).messageId, 'm_4');

        // Legacy import + LRU pruning to maxAnchors=3
        mem.importLegacyAnchors({
            'agent:nova:old1': { mode: 'anchor', messageId: 'm_1', messageIndex: 1, offset: -5, distanceFromBottom: 900, updatedAt: 10 },
            'agent:nova:old2': { mode: 'anchor', messageId: 'm_2', messageIndex: 2, offset: -5, distanceFromBottom: 800, updatedAt: 20 },
            'agent:nova:old3': { mode: 'anchor', messageId: 'm_3', messageIndex: 3, offset: -5, distanceFromBottom: 700, updatedAt: 30 },
        });
        assert.equal(mem.getAnchorForScope('agent:nova:old1'), null);
        assert.ok(mem.getAnchorForScope('agent:nova:old3'));

        // Bulk enable & delete cleanup
        mem.bulkSetTopicsEnabled([{ itemType: 'group', itemId: 'g1', topicId: 'gt1' }], true);
        assert.equal(mem.isTopicEnabled({ itemType: 'group', itemId: 'g1', topicId: 'gt1' }), true);
        mem.deleteItem({ itemType: 'agent', itemId: 'nova' });
        assert.equal(mem.isTopicEnabled(currentScope), false);
        assert.equal(mem.getAnchorForScope('agent:nova:old3'), null);
        assert.equal(mem.isTopicEnabled({ itemType: 'group', itemId: 'g1', topicId: 'gt1' }), true);
        mem.deleteTopics({ itemType: 'group', itemId: 'g1', topicIds: ['gt1'] });
        assert.equal(mem.isTopicEnabled({ itemType: 'group', itemId: 'g1', topicId: 'gt1' }), false);
        assert.equal(scopeKeyFor({ id: 'a', type: 'agent', topicId: 't' }), 'agent:a:t');
    } finally {
        mem.dispose();
        env.cleanup();
    }
});
