import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createConversationTurnNavigator } from '../modules/ui-system/conversation-turn-navigator.js';

const settle = () => new Promise(resolve => setImmediate(resolve));
async function fixture(t, overrides = {}) {
    const { window: w } = new JSDOM('<main><div class="chat-messages-container"><div id="chatMessages"></div></div></main>',
        { url: 'https://local.test/', pretendToBeVisual: true });
    const document = w.document;
    const root = document.getElementById('chatMessages');
    let topic = 'a', errors = 0, nav;
    ['user','assistant','assistant','user'].forEach((role, i) => {
        const el = document.createElement('article');
        el.className = `message-item ${role}`;
        el.dataset.messageId = `m${i}`;
        root.append(el);
    });
    const topics = { a: {}, b: {} };
    const bookmarkIO = {
        type: () => 'agent',
        read: ({ topicId }) => topics[topicId],
        write: ({ topicId }, id, color) => {
            if (color) topics[topicId][id] = color;
            else delete topics[topicId][id];
        },
        error: () => errors++, ...overrides
    };
    const mount = () => {
        nav?.dispose();
        nav = createConversationTurnNavigator({ document, messagesRoot: root,
            outlineScope: () => ['agent', topic], bookmarkIO });
        nav.mount();
    };
    mount();
    await settle();
    t.after(() => { nav.dispose(); w.close(); });
    const button = id => document.querySelector(`[data-turn-key="${id}"]`);
    const event = shiftKey => new w.MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey });
    return { w, root, mount, document, errors: () => errors,
        color: id => button(id).firstChild.style.getPropertyValue('--turn-mark'),
        right: (id, shift) => button(id).dispatchEvent(event(shift)),
        switchTo: key => { topic = key; nav.refresh(); },
        dots: () => document.querySelectorAll('.vcp-turn-palette button') };
}

test('two quick toggles cancel even when switching before the first write settles', async t => {
    const f = await fixture(t);
    f.right('m0');
    f.right('m0');
    f.switchTo('b');
    await settle();
    assert.equal(f.color('m0'), '');
    f.switchTo('a');
    await settle();
    assert.equal(f.color('m0'), '');
    assert.equal(f.errors(), 0);
});
test('rail toggles, six colors, last color and stable IDs survive remount and prepending', async t => {
    const f = await fixture(t);
    assert.equal(f.right('m0'), false);
    await settle();
    assert.equal(f.color('m0'), '#ffd34d');
    f.right('m0');
    await settle();
    assert.equal(f.color('m0'), '');
    f.right('m0', true);
    assert.equal(f.dots().length, 6);
    f.dots()[5].click();
    await settle();
    const earlier = f.root.firstChild.cloneNode(true);
    earlier.dataset.messageId = 'earlier';
    f.root.prepend(earlier);
    f.mount();
    await settle();
    assert.equal(f.color('m0'), '#bb91ff');
    assert.equal(f.color('earlier'), '');
    f.right('m3');
    await settle();
    assert.deepEqual(Object.keys(f.w.localStorage), ['vcp.turnMarks.v1:last']);
    assert.equal(f.color('m3'), '#bb91ff');
});

test('same IDs in other topics are isolated; detached palette cannot write', async t => {
    const f = await fixture(t);
    f.right('m0');
    f.right('m3', true);
    const stale = f.dots()[0];
    f.switchTo('b');
    assert.equal(f.dots().length, 0);
    stale.click();
    await settle();
    assert.equal(f.color('m0'), '');
    assert.equal(f.color('m3'), '');
    f.switchTo('a');
    await settle();
    assert.equal(f.color('m0'), '#ffd34d');
    assert.equal(f.color('m3'), '');
});

test('agent refresh keeps queued manual toggles on the same map and ignores other topics', async t => {
    let notify, reads = 0;
    const writes = [];
    const f = await fixture(t, {
        subscribe(fn) { notify = fn; return () => { notify = null; }; },
        read: () => ++reads === 1 ? {} : { m0: '#19abcd', m3: '#bb91ff' },
        write: (_, id, color) => writes.push([id, color])
    });
    const scope = { itemType: 'agent', itemId: 'agent', topicId: 'a' };
    notify({ ...scope, topicId: 'b' });
    notify({ ...scope, itemId: 'other' });
    notify(scope);
    f.right('m3');
    await settle();
    assert.equal(reads, 2);
    assert.equal(f.color('m0'), '#19abcd');
    assert.equal(f.color('m3'), '');
    assert.deepEqual(writes, [['m3', null]]);
    assert.equal(f.w.localStorage.length, 0);
});

test('late bookmark reads never repaint another topic', async t => {
    let release;
    const f = await fixture(t, {read: ({topicId}) => topicId === 'a' ? new Promise(r => { release = r; }) : { m0: '#ff647c' }});
    f.switchTo('b');
    await settle();
    release({ m0: '#ffd34d' });
    await settle();
    assert.equal(f.color('m0'), '#ff647c');
});

test('failed bookmark write does not display an unsaved mark', async t => {
    const f = await fixture(t, {write: async () => { throw new Error('write failed'); }});
    f.right('m0');
    await settle();
    assert.equal(f.errors(), 1);
    assert.equal(f.color('m0'), '');
});

test('picker survives focus transfer but closes on window blur, Escape or outside press', async t => {
    const f = await fixture(t);
    f.document.querySelector('[data-turn-key="m0"]').focus();
    f.right('m0', true);
    f.dots()[1].focus();
    assert.equal(f.dots().length, 6);
    f.dots()[1].click();
    await settle();
    assert.equal(f.color('m0'), '#ffa34d');
    for (const close of [
        () => f.w.dispatchEvent(new f.w.Event('blur')),
        () => f.document.dispatchEvent(new f.w.KeyboardEvent('keydown', { key: 'Escape' })),
        () => f.root.dispatchEvent(new f.w.Event('pointerdown', { bubbles: true }))
    ]) {
        f.right('m0', true);
        assert.equal(f.dots().length, 6);
        close();
        assert.equal(f.dots().length, 0);
        assert.equal(f.color('m0'), '#ffa34d');
    }
});