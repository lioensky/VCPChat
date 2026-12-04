import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createImageHandler } from '../modules/renderer/imageHandler.js';

test('image handlers retain only their owning Surface transport', () => {
    const dom = new JSDOM('<body class="light-theme"><section id="a"></section><section id="b"></section></body>', { url: 'https://example.test/' });
    const callsA = [];
    const callsB = [];
    const rootA = dom.window.document.getElementById('a');
    const rootB = dom.window.document.getElementById('b');
    const handlerA = createImageHandler({ fixUrl: value => value });
    const handlerB = createImageHandler({ fixUrl: value => value });
    handlerA.initialize({ chatMessagesDiv: rootA, electronAPI: { openImageViewer: value => callsA.push(value), showImageContextMenu() {} } });
    handlerB.initialize({ chatMessagesDiv: rootB, electronAPI: { openImageViewer: value => callsB.push(value), showImageContextMenu() {} } });

    handlerA.setContentAndProcessImages(rootA, '<img src="/a.png" alt="A">', 'a');
    handlerB.setContentAndProcessImages(rootB, '<img src="/b.png" alt="B">', 'b');
    rootA.querySelector('img').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    rootB.querySelector('img').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));

    assert.equal(callsA.length, 1);
    assert.equal(callsA[0].title, 'A');
    assert.equal(callsA[0].theme, 'light');
    assert.equal(callsB.length, 1);
    assert.equal(callsB[0].title, 'B');
    const retiredImageA = rootA.querySelector('img');
    handlerA.dispose();
    retiredImageA.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    assert.equal(callsA.length, 1, 'disposed image owner retained click authority');
    rootB.querySelector('img').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    assert.equal(callsB.length, 2, 'disposing one image owner affected another Surface');
    assert.throws(() => handlerA.setContentAndProcessImages(rootA, '', 'a'), /not initialized/);
    assert.doesNotThrow(() => handlerB.setContentAndProcessImages(rootB, '', 'b'));
});
test('clicking a linked image opens one viewer without navigating the chat', () => {
    const dom = new JSDOM('<section></section>', { url: 'file:///chat/main.html' });
    const root = dom.window.document.querySelector('section');
    const calls = [];
    const handler = createImageHandler();
    try {
        handler.initialize({ chatMessagesDiv: root, electronAPI: { openImageViewer: value => calls.push(value) } });
        handler.setContentAndProcessImages(root, '<a href="file:///preview.png"><img src="file:///preview.png"></a>', 'preview');
        const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
        root.querySelector('img').dispatchEvent(event);
        assert.equal(calls.length, 1);
        assert.equal(event.defaultPrevented, true);
    } finally {
        handler.dispose();
        dom.window.close();
    }
});

test('image dimension cache self-heals reserved aspect ratio when overwritten image loads with new ratio', () => {
    const dom = new JSDOM('<section></section>', { url: 'file:///chat/main.html' });
    const root = dom.window.document.querySelector('section');
    const handler = createImageHandler();
    try {
        handler.initialize({ chatMessagesDiv: root, electronAPI: { openImageViewer() {} } });

        // First load caches 400x200 (2 / 1)
        handler.setContentAndProcessImages(root, '<img class="message-attachment-image-thumbnail" src="file:///annotated.png">', 'm1');
        const img1 = root.querySelector('img');
        Object.defineProperty(img1, 'naturalWidth', { get: () => 400, configurable: true });
        Object.defineProperty(img1, 'naturalHeight', { get: () => 200, configurable: true });
        img1.dispatchEvent(new dom.window.Event('load'));

        // Re-render applies cached 400x200 reservation, then same-URL image loads at 200x400 (cropped/rotated)
        handler.setContentAndProcessImages(root, '<img class="message-attachment-image-thumbnail" src="file:///annotated.png">', 'm2');
        const img2 = root.querySelector('img');
        assert.equal(img2.style.aspectRatio, '400 / 200');
        Object.defineProperty(img2, 'naturalWidth', { get: () => 200, configurable: true });
        Object.defineProperty(img2, 'naturalHeight', { get: () => 400, configurable: true });
        img2.dispatchEvent(new dom.window.Event('load'));
        assert.equal(img2.style.aspectRatio, '200 / 400');
        assert.equal(img2.getAttribute('width'), '75');
        assert.equal(img2.getAttribute('height'), '150');
    } finally {
        handler.dispose();
        dom.window.close();
    }
});

test('dimension hints do not retain inline, blob or oversized source keys', () => {
    const dom = new JSDOM('<section></section>');
    const handler = createImageHandler();
    try {
        for (const src of ['data:image/png;base64,AAAA', 'blob:https://example.test/token', 'https://example.test/' + 'x'.repeat(512)]) {
            const img = dom.window.document.createElement('img');
            const release = handler.prepareAttachmentImage(img, src);
            Object.defineProperties(img, { naturalWidth: { value: 20 }, naturalHeight: { value: 10 } });
            img.dispatchEvent(new dom.window.Event('load'));
            release();
            const next = dom.window.document.createElement('img');
            const cleanup = handler.prepareAttachmentImage(next, src);
            assert.equal(next.style.aspectRatio, '');
            cleanup();
        }
    } finally { handler.dispose(); dom.window.close(); }
});
