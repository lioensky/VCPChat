import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatCoreClient } from '../modules/renderer/chatCoreClient.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 30; i++) await tick(); };
const scope = { itemType: 'agent', itemId: 'agent-a', topicId: 'topic-a' };
const topic = { ownerType: 'agent', ownerId: 'agent-a', topicId: 'topic-a' };

/** 一条假的视图连接；shows 按窗口里现有的历史回答“画面上是否已经是这样”。 */
async function harness(t, shown) {
    const encoder = new TextEncoder();
    const original = globalThis.fetch;
    let send;
    globalThis.fetch = async (_url, options) => ({
        ok: true, status: 200,
        body: new ReadableStream({
            start(controller) {
                send = frame => controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
                options.signal.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
            },
        }),
    });
    const log = [];
    const client = createChatCoreClient({
        api: { chatCoreView: async () => ({ success: true, url: 'http://127.0.0.1:1/v1/chat/view', token: 't' }), chatCoreCommand: async () => ({ success: true }) },
        getScope: () => scope,
        describe: () => ({}),
        stream: {},
        history: {
            sync: async target => { log.push(['sync', target]); },
            confirm: () => false,
            shows: (target, change) => { log.push(['shows', target, change]); return shown(change); },
            reconcile() {}, remove() {}, settled() {},
        },
        queue: { set() {} },
        returned: { restore() {}, flush() {} },
        reportError: (...args) => log.push(['error', ...args]),
    });
    t.after(() => { client.dispose(); globalThis.fetch = original; });
    client.watch();
    for (let i = 0; i < 500 && !send; i++) await tick();
    send({ reset: true });
    await settle();
    log.length = 0; // 首帧总要读一次历史
    return { send, log, syncs: () => log.filter(entry => entry[0] === 'sync').length };
}

test('窗口自己做的编辑与删除：核心报回来时不重读历史', async t => {
    const h = await harness(t, () => true);
    const edited = { id: 'm1', role: 'user', content: '改过' };
    h.send({ changes: [{ topic, upsert: edited, after: null }, { topic, remove: ['m2', 'm3'] }] });
    await settle();
    assert.equal(h.syncs(), 0);
    assert.deepEqual(h.log, [
        ['shows', scope, { topic, upsert: edited, after: null }],
        ['shows', scope, { topic, remove: ['m2', 'm3'] }],
    ]);
});

test('别处来的改动、整体替换与过了保留期的改动：重读一次历史', async t => {
    const h = await harness(t, change => Boolean(change.remove));
    h.send({ changes: [{ topic, remove: ['m2'] }, { topic, upsert: { id: 'm9', role: 'assistant', content: '插件写的' } }] });
    await settle();
    assert.equal(h.syncs(), 1, '一帧里只读一次');
    h.send({ changes: [{ topic, reread: true }] });
    await settle();
    assert.equal(h.syncs(), 2);
    h.send({ reread: [topic] });
    await settle();
    assert.equal(h.syncs(), 3);
    assert.equal(h.log.some(entry => entry[0] === 'error'), false);
});
