import test from 'node:test';
import assert from 'node:assert/strict';
import { Marked } from 'marked';
import { JSDOM } from 'jsdom';
import { createRenderTemplateCompiler } from '../modules/renderer/renderTemplateCompiler.js';
import { findExplicitStablePrefix, normalizeDivIslandTagLiterals } from '../modules/renderer/streamStableBoundary.js';
import { collectStrictAnimationIslands } from '../modules/renderer/strictAnimationIsland.js';
import { createStreamIslandGate } from '../modules/renderer/streamIslandGate.js';

const marked = new Marked();
const compiler = createRenderTemplateCompiler({
    mainRendererReferences: { markedInstance: marked },
    contentProcessor: { deIndentMisinterpretedCodeBlocks: text => text, applyContentProcessors: text => text },
});
const script = '\n(() => { const label = `<section>`; })();\n';
const island = [
    '<div class="card">',
    '  <style>.card { color: red }</style>',
    '',
    '  <div class="panel">',
    '    <div>禁用所有 `<script>` 当哑巴纯文本</div>',
    '    <div class="right">这里 `</div>` 不关根</div>',
    '  </div>',
    '',
    '  <div class="hint">点上面三个标签</div>',
    `  <script>${script}</script>`,
    '</div>',
].join('\n');

for (const messageRole of ['user', 'assistant']) {
    test(`Div example in ${messageRole} prose is text, genuine script and suffix survive`, () => {
        const source = `${island}\n\n后文 \`<script>\``;
        const html = compiler.renderMarkdownToHtmlUncached(source, { settings: {}, messageRole });
        const dom = JSDOM.fragment(html);
        assert.deepEqual([...dom.querySelectorAll('.card code')].map(node => node.textContent), ['<script>', '</div>']);
        assert.equal(dom.querySelector('.card .hint').textContent, '点上面三个标签');
        assert.equal(dom.querySelectorAll('script').length, 1);
        assert.equal(dom.querySelector('.card script').textContent, script);
        assert.equal(dom.querySelector('.card style').textContent, '.card { color: red }');
        assert.equal(dom.querySelector('p code').textContent, '<script>');
        assert.equal(dom.querySelector('pre'), null);
    });
}

test('stable and strict scanners retain the original root extent', () => {
    const source = `${island}\n\n后文`;
    assert.equal(findExplicitStablePrefix(source), island.length);
    assert.deepEqual(collectStrictAnimationIslands(source), [{ start: 0, end: island.length, hasScript: true }]);
});

test('incremental frames never feed a partial tag example back as HTML', () => {
    const gate = createStreamIslandGate();
    const epoch = {};
    const source = '<div><span>`<script>`</span><span>after</span></div>';
    const start = source.indexOf('`');

    for (let length = 1; length <= source.length; length++) {
        const result = gate.update(source.slice(0, length), { epoch, now: length * 1000 });
        if (length <= start || !result.commit) continue;
        assert.equal(findExplicitStablePrefix(source.slice(0, length)), length === source.length ? source.length : 0);
        const html = marked.parse(compiler.processStream(source.slice(0, result.length)));
        assert.equal(JSDOM.fragment(html).querySelector('script'), null, `script tag appeared at ${length}`);
        if (length === source.length) assert.match(html, /<code>&lt;script&gt;<\/code>/);
    }
});

test('preserves fences, prose, comments, attributes, scripts, styles, and pre/code contexts', () => {
    const unchanged = [
        '外面的 `<div>`',
        '```html\n<div>`<script>`</div>\n```',
        '<pre>\n<div>`<span>`</div>\n</pre>',
        '<div title="`<span>`"><!-- `<span>` --><pre>`<span>`</pre><code>`<span>`</code></div>',
        '<div><script>const label = `<span>`;</script><style>p::before { content: "`<span>`" }</style></div>',
        '<div>不闭合 `<span></span></div>',
        '<div>`<span class="x">`</div>',
        '<div>`ordinary`<script>`template`;</script></div>',
    ];
    for (const source of unchanged) assert.equal(normalizeDivIslandTagLiterals(source), source);
    assert.equal(normalizeDivIslandTagLiterals('<div>``<div><span>``</div>'), '<div><code>&lt;div&gt;&lt;span&gt;</code></div>');
    assert.equal(findExplicitStablePrefix('<div>example: `</div>'), 0);
    assert.equal(findExplicitStablePrefix('<div>example: `</div>`'), 0);
});
