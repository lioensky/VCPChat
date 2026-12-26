import assert from 'node:assert/strict';
import { test } from 'node:test';
import undici from 'undici';
import idleModule from '../modules/chat/sleepStreamIdle.js';

const { getChatStreamDispatcher, CHAT_STREAM_TIMEOUT_MS } = idleModule;

test('chat transport uses the shared 500 s header and stream idle budgets', t => {
    assert.equal(CHAT_STREAM_TIMEOUT_MS, 500_000);

    const dispatch = t.mock.method(undici.Agent.prototype, 'dispatch', () => true);
    const fetchDefaults = { headersTimeout: 300_000, bodyTimeout: 300_000 };
    const handler = {};
    getChatStreamDispatcher().dispatch(fetchDefaults, handler);
    getChatStreamDispatcher({ hasBodyWatchdog: false }).dispatch(fetchDefaults, handler);

    assert.deepEqual(dispatch.mock.calls.map(call => call.arguments), [
        [{ headersTimeout: 500_000, bodyTimeout: 0 }, handler],
        [{ headersTimeout: 500_000, bodyTimeout: 300_000 }, handler],
    ]);
});
