import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const originalWindow = global.window;
const bootstrapDom = new JSDOM('<!doctype html>');
global.window = bootstrapDom.window;
const { createStreamProjection } = await import('../modules/renderer/streamManager.js');
const { claimStreamFrame } = await import('../modules/renderer/streamFrameScheduler.js');
test.after(() => { global.window = originalWindow; bootstrapDom.window.close(); });

const context = { agentId: 'a', topicId: 't' };

async function fixture(ids, { options, parseCostMs = 0, smooth = true } = {}) {
    const dom = new JSDOM('<!doctype html><div id="chat"></div>', { pretendToBeVisual: true });
    const { window } = dom;
    const chat = window.document.getElementById('chat');
    let clock = 1000;
    let frames = [];
    window.requestAnimationFrame = callback => frames.push(callback);
    window.cancelAnimationFrame = handle => { frames[handle - 1] = null; };
    Object.defineProperty(window, 'performance', { value: { now: () => clock } });
    const observers = [];
    window.IntersectionObserver = class {
        constructor(callback, init) { Object.assign(this, { callback, near: Boolean(init.scrollMargin), targets: new Set() }); observers.push(this); }
        observe(target) { this.targets.add(target); }
        unobserve(target) { this.targets.delete(target); }
        disconnect() { this.targets.clear(); }
    };
    const log = { scrolls: 0, captures: 0, observed: [], desktop: [], parsed: [], paints: [] };
    const projection = createStreamProjection(options);
    projection.attachStreamProjection({
        window, document: window.document, chatMessagesDiv: chat,
        currentSelectedItemRef: { get: () => ({ id: 'a', type: 'agent' }) }, currentTopicIdRef: { get: () => 't' },
        viewAuthority: { isCurrent: ctx => ctx?.topicId === 't' },
        globalSettingsRef: { get: () => ({ enableSmoothStreaming: smooth, minChunkBufferSize: 1 }) },
        transientStreamHistory: {
            async prepare() {},
            finalize: async ({ content }) => ({ message: { role: 'assistant', content }, history: [] }),
        },
        electronAPI: { onDesktopStatus: listener => { listener({ connected: true }); return () => {}; }, desktopPush: packet => log.desktop.push(packet) },
        uiHelper: {
            captureChatScrollFollow: () => { log.captures++; return { followBottom: true, generation: 1 }; },
            scrollToBottom: request => { if (request?.immediate) log.scrolls++; },
        },
        parseTail: text => { log.parsed.push(text); clock += parseCostMs; return text; },
        parseFull: text => text,
        renderPostProcessedHtml: async (node, html) => { log.paints.push(html); node.innerHTML = html; },
        observeStreamSource: text => log.observed.push(text),
        renderMessage(message) {
            const item = window.document.createElement('article');
            item.className = 'message-item';
            item.dataset.messageId = message.id;
            item.innerHTML = '<div class="md-content"></div>';
            chat.append(item);
            return item;
        },
    });
    for (const id of ids) await projection.startStreamingMessage({ id, role: 'assistant', content: '', ...context });
    const item = id => chat.querySelector(`[data-message-id="${id}"]`);
    return {
        projection, chat, log, item, observers, window,
        text: id => item(id).querySelector('.md-content').textContent,
        send: (id, content) => projection.appendStreamChunk(id, { content }, context),
        frame(ms = 40) { clock += ms; const due = frames; frames = []; for (const callback of due) callback?.(clock); },
        settle() { for (let i = 0; i < 200 && projection.getDiagnostics().renderTimers; i++) this.frame(); },
        place(id, { visible = false, near = visible }) {
            for (const observer of observers) {
                if (observer.targets.has(item(id))) observer.callback([{ target: item(id), isIntersecting: observer.near ? near : visible }]);
            }
        },
        order: () => [...chat.querySelectorAll('.message-item')].map(node => node.dataset.messageId),
        async close() { await projection.dispose(); window.close(); },
    };
}

test('parallel visible streams never swap floors, and all stay below late history', async () => {
    const f = await fixture(['one', 'two', 'three']);
    let moves = 0;
    const observer = new f.window.MutationObserver(records => { moves += records.length; });
    observer.observe(f.chat, { childList: true });
    for (let i = 0; i < 4; i++) { for (const id of ['three', 'one', 'two']) f.send(id, `${id}-${i} `); f.frame(); }
    await Promise.resolve();
    assert.equal(moves, 0);

    const late = f.window.document.createElement('article');
    late.className = 'message-item';
    late.dataset.messageId = 'history';
    f.chat.append(late);
    for (const id of ['two', 'one', 'three']) f.send(id, 'more ');
    f.frame();
    assert.deepEqual(f.order(), ['history', 'one', 'two', 'three']);
    observer.disconnect();
    await f.close();
});

test('an offscreen stream stops painting but keeps its facts, then catches up when it comes near', async () => {
    const f = await fixture(['m']);
    f.send('m', 'visible ');
    f.settle();
    assert.equal(f.text('m'), 'visible ');

    f.place('m', { visible: false });
    f.log.parsed.length = f.log.observed.length = f.log.scrolls = 0;
    f.send('m', 'one two three four five six seven eight nine ten ');
    f.send('m', '<<<[DESKTOP_PUSH]>>><div>widget</div><<<[DESKTOP_PUSH_END]>>>');
    f.settle();
    assert.equal(f.log.parsed.length, 0, 'no render work while offscreen');
    assert.equal(f.log.scrolls, 0);
    assert.equal(f.text('m'), 'visible ');
    await new Promise(resolve => setTimeout(resolve, 230));
    assert.match(f.log.observed.at(-1), /nine ten/, 'project observation still sees the full text');
    assert.ok(f.log.desktop.length > 0, 'desktop push does not depend on painting');
    assert.match(f.projection.snapshotConversation({ itemType: 'agent', itemId: 'a', topicId: 't' })[0].accumulatedText, /nine ten/);
    assert.equal(f.projection.isStreamFrameParked('m'), true, 'the composer still sees an idle stream as idle');

    f.place('m', { near: true });
    f.frame();
    assert.match(f.text('m'), /nine ten/, 'no new chunk is needed and nothing replays letter by letter');
    await f.close();
});

test('an offscreen stream still paints the first text and the complete final answer', async () => {
    const f = await fixture(['m']);
    f.item('m').classList.add('thinking');
    f.send('m', 'first');
    f.frame();
    f.place('m', { visible: false });
    assert.match(f.text('m'), /first/);
    f.send('m', ' hidden rest');
    f.settle();
    await f.projection.projectStreamTerminal('m', 'completed', context);
    assert.equal(f.text('m'), 'first hidden rest');
    assert.equal(f.item('m').classList.contains('streaming'), false);
    assert.equal(f.observers.every(observer => observer.targets.size === 0), true);
    await f.close();
});

test('prepare then project shares one terminal paint, on screen or off', async () => {
    for (const offscreen of [false, true]) {
        const f = await fixture(['m']);
        f.send('m', 'visible ');
        f.settle();
        if (offscreen) f.place('m', { visible: false });
        f.send('m', 'rest');
        f.settle();
        f.log.paints.length = 0;
        const payload = { fullResponse: 'visible rest' };
        const model = f.projection.prepareStreamTerminal('m', 'completed', context, payload);
        const painted = f.projection.projectStreamTerminal('m', 'completed', context, payload);
        assert.equal(f.projection.projectStreamTerminal('m', 'completed', context, payload), painted);
        assert.equal((await model).content, 'visible rest');
        assert.equal((await painted).content, 'visible rest');
        assert.deepEqual(f.log.paints, ['visible rest']);
        assert.equal(f.text('m'), 'visible rest');
        await f.close();
    }
});

test('a bubble rebuilt offscreen under the same id is watched afresh and painted in full', async () => {
    const f = await fixture(['m', 'later']);
    f.send('m', 'first ');
    f.send('later', 'x');
    f.settle();
    f.place('m', { visible: false });
    f.send('m', 'second ');
    f.settle();
    assert.equal(f.text('m'), 'first ');

    const old = f.item('m');
    const rebuilt = old.cloneNode(true);
    old.replaceWith(rebuilt);
    f.send('m', 'third ');
    f.settle();
    assert.equal(f.text('m'), 'first second third ');
    assert.ok(f.observers.every(observer => observer.targets.has(rebuilt) && !observer.targets.has(old)));
    assert.deepEqual(f.order(), ['m', 'later']);

    f.place('m', { visible: false });
    f.send('m', 'fourth');
    f.settle();
    assert.equal(f.text('m').includes('fourth'), false, 'the new node freezes on its own tier');
    f.place('m', { near: true });
    f.settle();
    assert.equal(f.text('m'), 'first second third fourth');
    await f.close();
});

test('tool previews received offscreen are folded and appear on return', async () => {
    const f = await fixture(['m']);
    f.send('m', 'text ');
    f.settle();
    f.place('m', { visible: false });
    f.projection.appendStreamChunk('m', { vcpFcPreview: { parts: [{ index: 0, id: 'c', name: 'Tool', arguments: '{"a":' }] } }, context);
    f.settle();
    f.projection.appendStreamChunk('m', { vcpFcPreview: { parts: [{ index: 0, arguments: '"folded-value"}' }] } }, context);
    f.settle();
    assert.doesNotMatch(f.text('m'), /folded-value/);
    f.place('m', { near: true });
    f.settle();
    assert.match(f.text('m'), /folded-value/);
    await f.close();
});

test('one frame follows the bottom once, whatever the number of streams', async () => {
    const f = await fixture(['a1', 'a2', 'a3']);
    f.log.scrolls = f.log.captures = 0;
    for (const id of ['a1', 'a2', 'a3']) f.send(id, 'short');
    f.frame();
    assert.equal(f.log.parsed.length, 3);
    assert.deepEqual([f.log.captures, f.log.scrolls], [1, 1]);
    await f.close();
});

test('slow streams share one budget: visible first, one per round each, nobody starves', async () => {
    const f = await fixture(['near', 'v1', 'v2'], { parseCostMs: 20 });
    for (const id of ['near', 'v1', 'v2']) f.send(id, id);
    f.frame(); // 观察器在首次渲染时才挂上
    f.settle();
    f.place('near', { near: true });
    f.log.parsed.length = 0;
    for (const id of ['near', 'v1', 'v2']) f.send(id, '!');
    const perFrame = [];
    for (let i = 0; i < 3; i++) { const before = f.log.parsed.length; f.frame(1); perFrame.push(f.log.parsed.length - before); }
    assert.deepEqual(perFrame, [1, 1, 1]);
    assert.deepEqual(f.log.parsed, ['v1!', 'v2!', 'near!']);
    await f.close();
});

test('surfaces in one window draw on the same frame budget', () => {
    const win = {};
    claimStreamFrame(win, 1).spend(100);
    assert.equal(claimStreamFrame(win, 1).exhausted, true);
    assert.equal(claimStreamFrame(win, 2).exhausted, false);
    assert.equal(claimStreamFrame({}, 1).exhausted, false);
});

test('viewportScheduling: false keeps painting offscreen streams', async () => {
    const f = await fixture(['m'], { options: { viewportScheduling: false } });
    assert.equal(f.observers.length, 0);
    f.send('m', 'all of it');
    f.settle();
    assert.equal(f.text('m'), 'all of it');
    await f.close();
});
