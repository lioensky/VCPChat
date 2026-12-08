'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const rootDir = path.resolve(__dirname, '..');

test('ScriptoriumMarkdownFile 内嵌气泡阅读支持握手渲染、默认勾选、大纲跳转与切回清理', async () => {
    const dom = new JSDOM(`<!DOCTYPE html><body>
        <div id="welcome-state" hidden></div>
        <button id="edit-mode-btn" class="surface-mode"></button>
        <button id="md-bubble-toggle-btn" hidden></button>
        <button id="vchat-preview-btn" hidden></button>
        <span id="zoom-value">100%</span>
        <input id="zoom-range" type="range" min="50" max="200" step="10" value="100">
        <div id="outline-tree"><button class="outline-item"><span class="outline-item-title">Target Heading</span></button></div>
        <div id="document-workspace">
            <section id="vchat-bubble-host" hidden>
                <strong id="vchat-bubble-doc-name"></strong>
                <input id="md-default-bubble-checkbox" type="checkbox">
                <iframe id="vchat-bubble-frame"></iframe>
            </section>
        </div>
    </body>`, { url: 'http://localhost/' });

    const listeners = new Map();
    const currentDoc = {
        name: 'demo.md',
        filePath: '/tmp/docs/demo.md',
        dirty: false,
        markdownFile: { dir: '/tmp/docs' },
    };
    const posted = [];
    const openedLinks = [];
    const frameWindow = { postMessage: (msg) => posted.push(msg) };
    Object.defineProperty(dom.window.document.getElementById('vchat-bubble-frame'), 'contentWindow', {
        value: frameWindow,
    });

    const ctx = {
        window: dom.window,
        document: dom.window.document,
        localStorage: dom.window.localStorage,
        MutationObserver: dom.window.MutationObserver,
        Event: dom.window.Event,
        CSS: { escape: (v) => v },
        console,
        setTimeout,
        clearTimeout,
        requestAnimationFrame: (fn) => setTimeout(fn, 0),
        ScriptoriumFileViews: {
            doc: () => currentDoc,
            overlay: () => null,
            toast: () => {},
            make: (tag, cls, text) => {
                const el = dom.window.document.createElement(tag);
                if (cls) el.className = cls;
                if (text) el.textContent = text;
                return el;
            },
            button: (cls, title, text, act) => {
                const el = dom.window.document.createElement('button');
                if (cls) el.className = cls;
                if (title) el.title = title;
                if (text) el.textContent = text;
                if (act) el.addEventListener('click', act);
                return el;
            },
            escapeHtml: (s) => String(s || ''),
            on: (name, fn) => { (listeners.get(name) || listeners.set(name, []).get(name)).push(fn); },
        },
        ScriptoriumFileSession: {
            current: () => currentDoc,
            source: () => '# Target Heading\n\n![pic](./img/a.png)',
            flush: () => {},
            subscribe: () => () => {},
            openPath: async () => {},
        },
        scriptoriumAPI: {
            loadViewerAppearance: async () => ({ success: true, settings: { fontScale: 1.1 } }),
            markdownFile: async () => ({}),
            markdownOpenLink: async (payload) => { openedLinks.push(payload); return { kind: 'external' }; },
        },
    };
    ctx.window.ScriptoriumFileViews = ctx.ScriptoriumFileViews;
    ctx.window.ScriptoriumFileSession = ctx.ScriptoriumFileSession;
    ctx.window.scriptoriumAPI = ctx.scriptoriumAPI;

    vm.createContext(ctx);
    const code = await fs.readFile(path.join(rootDir, 'ScriptoriumModules', 'scriptorium-markdown-file.js'), 'utf8');
    vm.runInContext(code, ctx, { filename: 'scriptorium-markdown-file.js' });

    const doc = dom.window.document;
    assert.equal(doc.getElementById('md-bubble-toggle-btn').hidden, false);
    assert.equal(doc.getElementById('vchat-preview-btn').hidden, false);
    assert.equal(doc.getElementById('vchat-bubble-host').hidden, true);

    doc.getElementById('md-bubble-toggle-btn').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(doc.getElementById('vchat-bubble-host').hidden, false);
    assert.equal(doc.body.classList.contains('scriptorium-bubble-open'), true);
    assert.ok(doc.getElementById('vchat-bubble-frame').getAttribute('src').includes('embedded=1'));

    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
        source: frameWindow,
        data: { type: 'scriptorium-embedded-ready' },
    }));
    assert.ok(posted.some((m) => m.type === 'scriptorium-embedded-render' && m.text.includes('file:///tmp/docs/img/a.png')));

    doc.querySelector('.outline-item').click();
    assert.ok(posted.some((m) => m.type === 'scriptorium-embedded-scroll-target' && m.kind === 'heading' && m.text === 'Target Heading'));

    doc.getElementById('md-default-bubble-checkbox').checked = true;
    doc.getElementById('md-default-bubble-checkbox').dispatchEvent(new dom.window.Event('change'));
    assert.equal(dom.window.localStorage.getItem('scriptorium:md-default-bubble'), '1');

    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
        source: frameWindow,
        data: { type: 'scriptorium-embedded-link', href: './next.md' },
    }));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(JSON.stringify(openedLinks), JSON.stringify([{ href: './next.md', dir: '/tmp/docs' }]));

    doc.getElementById('edit-mode-btn').click();
    assert.equal(doc.getElementById('vchat-bubble-host').hidden, true);
    assert.equal(doc.body.classList.contains('scriptorium-bubble-open'), false);
    assert.ok(posted.some((m) => m.type === 'scriptorium-embedded-clear'));
});
