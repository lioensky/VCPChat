import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import undici from 'undici';
import idleModule from '../modules/chat/sleepStreamIdle.js';

const { createSleepStreamIdle, getChatStreamDispatcher, CHAT_STREAM_TIMEOUT_MS, CHAT_BODY_IDLE_MS } = idleModule;

test('chat transport uses the shared 500 s header and stream idle budgets', t => {
    assert.equal(CHAT_STREAM_TIMEOUT_MS, 500_000);
    assert.equal(CHAT_BODY_IDLE_MS, CHAT_STREAM_TIMEOUT_MS);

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

async function openStream(t, mode) {
    const server = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: first\n\n');
        if (mode === 'continue') {
            const timer = setTimeout(() => res.end('data: [DONE]\n\n'), 200);
            res.once('close', () => clearTimeout(timer));
        }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.close(); server.closeAllConnections(); });
    const idle = createSleepStreamIdle({ idleMs: 100, wakeGraceMs: 0 });
    t.after(() => idle.close());
    const user = new AbortController();
    const response = await fetch(`http://127.0.0.1:${server.address().port}`, {
        dispatcher: getChatStreamDispatcher(),
        signal: AbortSignal.any([idle.signal, user.signal]),
    });
    idle.touch();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const first = decoder.decode((await reader.read()).value);
    assert.match(first, /first/);
    return { idle, user, reader, decoder, first };
}

test('ordinary HTTP stream still times out without body bytes', { timeout: 3000 }, async t => {
    const { idle, reader } = await openStream(t, 'quiet');
    await assert.rejects(reader.read());
    assert.equal(idle.signal.reason?.code, 'VCP_CHAT_BODY_IDLE_TIMEOUT');
});
