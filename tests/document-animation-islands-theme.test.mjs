import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import { createDocumentContentSurface } from '../modules/renderer/documentContentSurface.js';

const require = createRequire(import.meta.url);
const { Marked } = require('marked');
const purify = readFileSync(new URL('../vendor/purify.min.js', import.meta.url), 'utf8');

function createAnimationFixture() {
    const dom = new JSDOM('<main></main>', { runScripts: 'outside-only' });
    dom.window.eval(purify);
    const root = dom.window.document.querySelector('main');
    const parser = new Marked();
    dom.window.marked = parser;
    const surface = createDocumentContentSurface({
        root,
        parser,
        sanitize: dom.window.DOMPurify.sanitize,
        animationIslands: true,
    });
    return { root, surface, window: dom.window, close: () => { surface.dispose(); dom.window.close(); } };
}

test('documentAnimationIslands 在浅色模式下透传扩展主题变量、同步 light-theme 契约并自动适配暗色卡片 CSS', t => {
    const { root, surface, window, close } = createAnimationFixture();
    t.after(close);

    const doc = window.document;
    doc.body.classList.add('light-theme');
    doc.body.dataset.vcpTheme = 'light';
    const themeStyle = doc.createElement('style');
    themeStyle.textContent = `
        body.light-theme {
            --primary-text: #1B211F;
            --panel-bg: rgba(252, 250, 244, 0.88);
            --accent-bg: #E7E1D5;
            --button-bg: #B94832;
            --assistant-bubble-bg: rgba(252, 250, 244, 0.84);
        }
    `;
    doc.head.append(themeStyle);

    const markdown = [
        '<div id="vcp-root" class="demo-card">',
        '<style>',
        '.demo-card { background: #141923; color: #f8fafc; border: 1px solid #334155; }',
        '.demo-card .tab { background: var(--panel-bg); }',
        '.demo-card .tab.is-active { background: var(--accent-bg); }',
        '</style>',
        '<div class="tab is-active">Tab A</div>',
        '</div>',
    ].join('\n');

    surface.mount(markdown);

    const frame = root.querySelector('iframe.vcp-document-animation-frame');
    assert.ok(frame, '应当渲染出文档动画岛 iframe');
    assert.match(frame.style.cssText, /color-scheme:\s*light/i);

    const srcdoc = frame.getAttribute('srcdoc') || '';
    assert.match(srcdoc, /html\{overflow:hidden;color-scheme:light\}/);
    assert.match(srcdoc, /color:var\(--primary-text\)/);
    assert.match(srcdoc, /"--panel-bg","rgba\(252, 250, 244, 0\.88\)"/);
    assert.match(srcdoc, /"--accent-bg","#E7E1D5"/);
    assert.match(srcdoc, /"--button-bg","#B94832"/);
    assert.match(srcdoc, /"--assistant-bubble-bg","rgba\(252, 250, 244, 0\.84\)"/);
    assert.match(srcdoc, /const isLight = true;/);
    assert.match(srcdoc, /const themeMode = "light";/);
    assert.match(srcdoc, /document\.documentElement\.classList\.toggle\('light-theme', isLight\);/);
    assert.match(srcdoc, /document\.documentElement\.dataset\.vcpTheme = themeMode;/);
    assert.match(srcdoc, /document\.body\.classList\.toggle\('light-theme', isLight\);/);
    assert.match(srcdoc, /document\.body\.dataset\.vcpTheme = themeMode;/);
    const styleMatch = srcdoc.match(/style\.textContent\s*=\s*("(?:\\.|[^"\\])*");/);
    assert.ok(styleMatch, '应当序列化注入 scopedCss');
    const injectedCss = JSON.parse(styleMatch[1]);
    assert.match(injectedCss, /body\.light-theme #vcp-island-body \.demo-card/);
    assert.match(injectedCss, /body\[data-vcp-theme="light"\] #vcp-island-body \.demo-card/);
});

test('documentAnimationIslands 在声明 color-scheme: dark 的深色模式下使用 color-scheme:dark 并保留显式主题选择器作用域', t => {
    const { root, surface, window, close } = createAnimationFixture();
    t.after(close);

    const doc = window.document;
    doc.body.classList.remove('light-theme');
    doc.body.dataset.vcpTheme = 'dark';
    const themeStyle = doc.createElement('style');
    themeStyle.textContent = `
        :root {
            color-scheme: dark;
            --primary-text: #F2F0E9;
            --panel-bg: rgba(32, 37, 42, 0.86);
        }
    `;
    doc.head.append(themeStyle);

    const markdown = [
        '<div id="vcp-root" class="explicit-card">',
        '<style>',
        '.explicit-card { background: #20252a; color: #f2f0e9; }',
        'body.light-theme .explicit-card { background: #fcfaf4; color: #1b211f; }',
        '</style>',
        '<div>Hello</div>',
        '</div>',
    ].join('\n');

    surface.mount(markdown);

    const frame = root.querySelector('iframe.vcp-document-animation-frame');
    assert.ok(frame);
    assert.match(frame.style.cssText, /color-scheme:\s*dark/i);

    const srcdoc = frame.getAttribute('srcdoc') || '';
    assert.match(srcdoc, /html\{overflow:hidden;color-scheme:dark\}/);
    assert.match(srcdoc, /const isLight = false;/);
    assert.match(srcdoc, /const themeMode = "dark";/);
    assert.match(srcdoc, /document\.documentElement\.classList\.toggle\('light-theme', isLight\);/);
    assert.match(srcdoc, /document\.documentElement\.dataset\.vcpTheme = themeMode;/);
    assert.match(srcdoc, /document\.body\.classList\.toggle\('light-theme', isLight\);/);
    assert.match(srcdoc, /document\.body\.dataset\.vcpTheme = themeMode;/);
    const styleMatch = srcdoc.match(/style\.textContent\s*=\s*("(?:\\.|[^"\\])*");/);
    assert.ok(styleMatch, '应当序列化注入 scopedCss');
    const injectedCss = JSON.parse(styleMatch[1]);
    assert.match(injectedCss, /body\.light-theme #vcp-island-body \.explicit-card/);
    assert.doesNotMatch(injectedCss, /body\[data-vcp-theme="light"\] #vcp-island-body \.explicit-card/);
});

test('documentAnimationIslands 在未声明 color-scheme 的深色皮肤下沿用 color-scheme:light 维持透明合成并同步 dark 契约', t => {
    const { root, surface, window, close } = createAnimationFixture();
    t.after(close);

    const doc = window.document;
    doc.body.classList.remove('light-theme');
    doc.body.dataset.vcpTheme = 'dark';
    const themeStyle = doc.createElement('style');
    themeStyle.textContent = `
        :root {
            --primary-text: #E5E7EB;
            --panel-bg: #30363d;
        }
    `;
    doc.head.append(themeStyle);

    const markdown = [
        '<div id="vcp-root" class="legacy-dark-card">',
        '<style>',
        '.legacy-dark-card { background: var(--panel-bg); color: var(--primary-text); }',
        '</style>',
        '<div>Legacy Dark</div>',
        '</div>',
    ].join('\n');

    surface.mount(markdown);

    const frame = root.querySelector('iframe.vcp-document-animation-frame');
    assert.ok(frame);
    assert.match(frame.style.cssText, /color-scheme:\s*light/i);

    const srcdoc = frame.getAttribute('srcdoc') || '';
    assert.match(srcdoc, /html\{overflow:hidden;color-scheme:light\}/);
    assert.match(srcdoc, /const isLight = false;/);
    assert.match(srcdoc, /const themeMode = "dark";/);
    assert.match(srcdoc, /"--panel-bg","#30363d"/);
});
