import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
    createTopicScrollStateStore,
    MAX_SCROLL_STATE_ENTRIES,
} = require('../modules/services/topicScrollStateStore.js');
const {
    createMainChatScrollOwner,
    captureViewportScrollTarget,
} = await import('../modules/renderer/mainChatScrollOwner.js');

function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-scroll-states-'));
}

test('topicScrollStateStore persists on exit, drops bottom entries, enforces LRU 1000, and tolerates corrupt JSON', () => {
    const dir = makeTempDir();
    try {
        const store = createTopicScrollStateStore({ appDataRoot: dir });
        assert.equal(fs.existsSync(store.getStorePath()), false);

        // Runtime updates stay in RAM only
        store.setSnapshot({
            'agent:nova:topic_1': {
                mode: 'anchor',
                messageId: 'msg-42',
                messageIndex: 41,
                offset: -32.5,
                distanceFromBottom: 1480,
                updatedAt: 1000,
            },
            'agent:nova:topic_bottom': {
                mode: 'bottom',
                messageId: 'msg-99',
            },
            'bad:key': {
                mode: 'anchor',
                messageId: 'msg-1',
            },
        });
        assert.equal(fs.existsSync(store.getStorePath()), false);

        const exitWrite = store.persistOnExitSync();
        assert.equal(exitWrite.success, true);
        assert.equal(exitWrite.count, 1);
        assert.equal(fs.existsSync(store.getStorePath()), true);

        const nextStore = createTopicScrollStateStore({ appDataRoot: dir });
        const taken = nextStore.takePersisted();
        assert.equal(taken.success, true);
        assert.equal(fs.existsSync(store.getStorePath()), false);
        assert.deepEqual(Object.keys(taken.states), ['agent:nova:topic_1']);
        assert.equal(taken.states['agent:nova:topic_1'].messageId, 'msg-42');
        assert.equal(taken.states['agent:nova:topic_1'].offset, -32.5);

        // LRU cap at MAX_SCROLL_STATE_ENTRIES (1000)
        const bulk = {};
        for (let i = 0; i < MAX_SCROLL_STATE_ENTRIES + 50; i += 1) {
            bulk[`agent:nova:t_${i}`] = {
                mode: 'anchor',
                messageId: `m_${i}`,
                messageIndex: i,
                offset: -10,
                distanceFromBottom: 500,
                updatedAt: i + 1,
            };
        }
        nextStore.setSnapshot(bulk);
        const bulkWrite = nextStore.persistOnExitSync();
        assert.equal(bulkWrite.count, MAX_SCROLL_STATE_ENTRIES);
        const afterPrune = nextStore.getSnapshot();
        assert.equal(afterPrune['agent:nova:t_0'], undefined);
        assert.ok(afterPrune[`agent:nova:t_${MAX_SCROLL_STATE_ENTRIES + 49}`]);

        // Corrupt JSON recovery
        fs.writeFileSync(store.getStorePath(), '{corrupt', 'utf8');
        const corruptStore = createTopicScrollStateStore({ appDataRoot: dir });
        const recovered = corruptStore.takePersisted();
        assert.equal(recovered.success, true);
        assert.deepEqual(recovered.states, {});

        // Early exit before takePersisted or renderer snapshot must preserve existing file
        corruptStore.setSnapshot({
            'agent:nova:keep_me': { mode: 'anchor', messageId: 'm1', messageIndex: 1, offset: -5, distanceFromBottom: 100, updatedAt: 99 },
        });
        corruptStore.persistOnExitSync();
        const coldUnHydratedStore = createTopicScrollStateStore({ appDataRoot: dir });
        const earlyExit = coldUnHydratedStore.persistOnExitSync();
        assert.equal(earlyExit.preservedExisting, true);
        assert.equal(fs.existsSync(store.getStorePath()), true);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('mainChatScrollOwner tracks activeRenderedScopeKey independently of currentTopicId, guards unrevealed fast-switches, and flushes on exit', async () => {
    let followBottom = false;
    let programmatic = false;
    let scrollTop = 650;
    const syncedPayloads = [];
    const scrollContainer = {
        scrollTop: 650,
        scrollHeight: 3000,
        clientHeight: 800,
        getBoundingClientRect: () => ({ top: 100, bottom: 900, height: 800 }),
    };
    const msgItems = [
        { dataset: { messageId: 'm0' }, getBoundingClientRect: () => ({ top: -400, bottom: -50 }) },
        { dataset: { messageId: 'm1' }, getBoundingClientRect: () => ({ top: 65, bottom: 260 }) },
        { dataset: { messageId: 'm2' }, getBoundingClientRect: () => ({ top: 265, bottom: 520 }) },
    ];
    const messagesRoot = {
        querySelectorAll: () => msgItems,
    };

    const owner = createMainChatScrollOwner({
        electronAPI: {
            takeTopicScrollStates: async () => ({
                success: true,
                states: {
                    'agent:nova:topic_persisted': {
                        mode: 'anchor',
                        messageId: 'm-saved',
                        messageIndex: 12,
                        offset: -20,
                        distanceFromBottom: 900,
                        updatedAt: 500,
                    },
                },
            }),
            syncTopicScrollStates: (snapshot) => {
                syncedPayloads.push(snapshot);
            },
        },
        getScrollContainer: () => {
            scrollContainer.scrollTop = scrollTop;
            return scrollContainer;
        },
        getMessagesRoot: () => messagesRoot,
        uiHelper: {
            getChatScrollSnapshotMeta: () => ({
                followBottom,
                programmatic,
                distanceFromBottom: scrollContainer.scrollHeight - scrollTop - scrollContainer.clientHeight,
            }),
        },
        syncDelayMs: 10,
        scrollDebounceMs: 10,
        exposeWindowFlushHook: false,
    });

    // Before hydrate(), flushSnapshot() must return null so early shutdown never wipes persisted states
    assert.equal(owner.flushSnapshot(), null);
    assert.equal(syncedPayloads.length, 0);

    await owner.hydrate();
    assert.equal(syncedPayloads.length, 1);
    assert.equal(owner.getTargetForScope({ itemType: 'agent', itemId: 'nova', topicId: 'topic_persisted' }).messageId, 'm-saved');

    // Unrevealed fast switch must NOT overwrite persisted entry for topic_persisted
    owner.setRenderedScope({ itemType: 'agent', itemId: 'nova', topicId: 'topic_persisted' }, { settled: false });
    assert.equal(owner.saveActiveViewportNow(), false);
    assert.equal(owner.getTargetForScope({ itemType: 'agent', itemId: 'nova', topicId: 'topic_persisted' }).messageId, 'm-saved');

    // Revealed topic saves under activeRenderedScopeKey cleanly
    owner.markFirstRevealSettled({ itemType: 'agent', itemId: 'nova', topicId: 'topic_persisted' });
    assert.equal(owner.saveActiveViewportNow(), true);
    const saved = owner.getTargetForScope({ itemType: 'agent', itemId: 'nova', topicId: 'topic_persisted' });
    assert.equal(saved.messageId, 'm1');
    assert.equal(saved.messageIndex, 1);
    assert.equal(saved.offset, -35);

    // Moving back to bottom clears the key so bottom topics take 0 quota
    followBottom = true;
    scrollTop = 2200;
    owner.saveActiveViewportNow();
    assert.equal(owner.getTargetForScope({ itemType: 'agent', itemId: 'nova', topicId: 'topic_persisted' }), null);

    // Non-bottom scroll debounce syncs & flushSnapshot forces immediate capture before window close
    followBottom = false;
    scrollTop = 650;
    programmatic = true;
    owner.onViewportScroll(); // ignored while programmatic
    await new Promise(r => setTimeout(r, 30));
    assert.equal(owner.getTargetForScope({ itemType: 'agent', itemId: 'nova', topicId: 'topic_persisted' }), null);

    programmatic = false;
    const flushed = owner.flushSnapshot();
    assert.equal(flushed['agent:nova:topic_persisted'].messageId, 'm1');
    assert.ok(syncedPayloads.length > 0);

    // Deletion cleanup (both deleteTopics and deleteItem with { itemId, itemType } shape)
    owner.deleteTopics({ itemType: 'agent', itemId: 'nova', topicIds: ['topic_persisted'] });
    assert.equal(owner.getTargetForScope({ itemType: 'agent', itemId: 'nova', topicId: 'topic_persisted' }), null);

    owner.setRenderedScope({ itemType: 'agent', itemId: 'nova', topicId: 'topic_item_del' }, { settled: true });
    owner.saveActiveViewportNow();
    assert.equal(owner.getTargetForScope({ itemType: 'agent', itemId: 'nova', topicId: 'topic_item_del' }).messageId, 'm1');
    owner.deleteItem({ itemId: 'nova', itemType: 'agent' });
    assert.equal(owner.getTargetForScope({ itemType: 'agent', itemId: 'nova', topicId: 'topic_item_del' }), null);

    // Direct capture helper sanity check
    const bottomCap = captureViewportScrollTarget(
        { scrollTop: 2200, scrollHeight: 3000, clientHeight: 800, getBoundingClientRect: () => ({ top: 0, bottom: 800 }) },
        messagesRoot,
        { getChatScrollSnapshotMeta: () => ({ followBottom: true, distanceFromBottom: 0 }) }
    );
    assert.deepEqual(bottomCap, { mode: 'bottom' });

    // Hidden / zero-sized container must return null rather than falsely reporting bottom
    const hiddenCap = captureViewportScrollTarget(
        { scrollTop: 0, scrollHeight: 0, clientHeight: 0, getBoundingClientRect: () => ({ top: 0, bottom: 0 }) },
        messagesRoot,
        { getChatScrollSnapshotMeta: () => ({ followBottom: false, distanceFromBottom: 0 }) }
    );
    assert.equal(hiddenCap, null);

    owner.dispose();
});
