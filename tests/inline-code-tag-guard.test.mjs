import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { Marked as Marked12 } from '../node_modules/marked/lib/marked.esm.js';
import { applyMarkdownPolicy } from '../modules/renderer/markdownPolicy.js';
import {
    guardOrphanInlineCodeTags,
    parseMarkdownWithInlineTagGuard,
} from '../modules/renderer/inlineCodeTagGuard.js';

const realm = vm.createContext({});
vm.runInContext(fs.readFileSync(new URL('../vendor/marked.min.js', import.meta.url), 'utf8'), realm);

function createParsers() {
    return [
        ['vendor marked', applyMarkdownPolicy(new realm.marked.Marked({ gfm: true, breaks: true }))],
        ['worker marked@12.0.2', applyMarkdownPolicy(new Marked12({ gfm: true, breaks: true }))],
    ];
}

test('escapes leaked orphan <pre><code> from malformed nested backticks without infecting following blocks', () => {
    const markdown = [
        '- `NEW 18.4.2`：**`0` 个**；5 组最小复现（含 `<!-- -->` 粗体边界、嵌套 `` ` ``` ` `` / `` ` `` ` `` + `` `language-*` `` + `` `<pre><code>` ``）全部输出标准转义 HTML。',
        '- 既有单测套件（20 个相关测试文件）：',
        '',
        '---',
        '',
        '### 下方标题',
    ].join('\n');

    for (const [label, parser] of createParsers()) {
        const html = parseMarkdownWithInlineTagGuard(parser, markdown);
        assert.doesNotMatch(html, /<pre><code>/, `${label}: must not emit raw unclosed <pre><code>`);
        assert.match(html, /&lt;pre&gt;&lt;code&gt;/, `${label}: orphan tags should render as literal escaped text`);
        assert.match(html, /<li>既有单测套件（20 个相关测试文件）：<\/li>/, `${label}: following list item intact`);
        assert.match(html, /<hr>/, `${label}: following horizontal rule intact`);
        assert.match(html, /<h3>下方标题<\/h3>/, `${label}: following heading intact`);
    }
});

test('escapes orphan active formatting tags (b, i, em, strong, code, pre) including non-void self-closing forms', () => {
    const samples = [
        ['a <code>unclosed\n\nb', '&lt;code&gt;', /<p>a &lt;code&gt;unclosed<\/p>/],
        ['a </code>orphan', '&lt;/code&gt;', /<p>a &lt;\/code&gt;orphan<\/p>/],
        ['a <PRE class="x">unclosed', '&lt;PRE class=&quot;x&quot;&gt;', /<p>a &lt;PRE class=&quot;x&quot;&gt;unclosed<\/p>/],
        ['a <b>unclosed\n\nnext', '&lt;b&gt;', /<p>a &lt;b&gt;unclosed<\/p>/],
        ['a <i>unclosed\n\nnext', '&lt;i&gt;', /<p>a &lt;i&gt;unclosed<\/p>/],
        ['a <em>unclosed\n\nnext', '&lt;em&gt;', /<p>a &lt;em&gt;unclosed<\/p>/],
        ['a <strong>unclosed\n\nnext', '&lt;strong&gt;', /<p>a &lt;strong&gt;unclosed<\/p>/],
        ['a <code/> unclosed', '&lt;code/&gt;', /<p>a &lt;code\/&gt; unclosed<\/p>/],
        ['a <pre/> unclosed', '&lt;pre/&gt;', /<p>a &lt;pre\/&gt; unclosed<\/p>/],
        ['a <b/> unclosed', '&lt;b/&gt;', /<p>a &lt;b\/&gt; unclosed<\/p>/],
    ];

    for (const [label, parser] of createParsers()) {
        for (const [input, expectedLiteral, pattern] of samples) {
            const html = parseMarkdownWithInlineTagGuard(parser, input);
            assert.match(html, pattern, `${label}: ${input} -> ${expectedLiteral}`);
        }
    }
});

test('preserves legitimate paired inline HTML, cross-nested markdown wrappers, and attribute strings', () => {
    for (const [label, parser] of createParsers()) {
        assert.match(
            parseMarkdownWithInlineTagGuard(parser, '**<code>cross bold**</code>'),
            /<strong><code>cross bold<\/strong><\/code>/,
            label,
        );
        assert.match(
            parseMarkdownWithInlineTagGuard(parser, '[**<code>hi**](https://example.com)</code>'),
            /<a href="https:\/\/example\.com"><strong><code>hi<\/strong><\/a><\/code>/,
            label,
        );
        assert.match(
            parseMarkdownWithInlineTagGuard(parser, '<b><code>crossed</b></code>'),
            /<b><code>crossed<\/b><\/code>/,
            label,
        );
        assert.match(
            parseMarkdownWithInlineTagGuard(parser, 'a <code title="</code>">ok</code> b'),
            /<code title="<\/code>">ok<\/code>/,
            label,
        );
        assert.match(
            parseMarkdownWithInlineTagGuard(parser, 'a <br> <col> <iframe> <img> <button> <span> <sub> <sup> b'),
            /<br> <col> <iframe> <img> <button> <span> <sub> <sup>/,
            label,
        );
    }
});

test('does not descend into image alt tokens when balancing inline tags', () => {
    for (const [label, parser] of createParsers()) {
        const html = parseMarkdownWithInlineTagGuard(parser, '![<code>alt](https://example.com/a.png)</code>');
        assert.match(html, /&lt;\/code&gt;/, `${label}: trailing orphan </code> must still be escaped`);
    }
});

test('leaves block-level HTML islands untouched even when split by blank lines', () => {
    const island = [
        '<div id="vcp-root" class="demo">',
        '  <style>.demo { color: red; }</style>',
        '  <b>hi</b>',
        '',
        '  <p><code>ok</code></p>',
        '  <script>const tag = "<code>";</script>',
        '</div>',
    ].join('\n');

    for (const [label, parser] of createParsers()) {
        const html = parseMarkdownWithInlineTagGuard(parser, island);
        assert.match(html, /<div id="vcp-root" class="demo">/);
        assert.match(html, /<style>\.demo \{ color: red; \}<\/style>/);
        assert.match(html, /<b>hi<\/b>/);
        assert.match(html, /<p><code>ok<\/code><\/p>/);
        assert.match(html, /<script>const tag = "<code>";<\/script>/, label);
    }
});

test('isolates table cells, headings, blockquotes, and nested list items independently', () => {
    const markdown = [
        '# Title <code>unclosed',
        '',
        '| H <b> | H2 |',
        '| --- | --- |',
        '| C <code> | ok |',
        '',
        '> quote <i>open',
        '>',
        '> next </i>',
        '',
        '- outer <code>open',
        '  - inner </code>close',
    ].join('\n');

    for (const [label, parser] of createParsers()) {
        const html = parseMarkdownWithInlineTagGuard(parser, markdown);
        assert.match(html, /<h1>Title &lt;code&gt;unclosed<\/h1>/, label);
        assert.match(html, /<th>H &lt;b&gt;<\/th>/, label);
        assert.match(html, /<td>C &lt;code&gt;<\/td>/, label);
        assert.match(html, /<p>quote &lt;i&gt;open<\/p>/, label);
        assert.match(html, /<p>next &lt;\/i&gt;<\/p>/, label);
        assert.match(html, /outer &lt;code&gt;open/, label);
        assert.match(html, /inner &lt;\/code&gt;close/, label);
    }
});

test('preserves tokens array identity and reference-style links', () => {
    const markdown = 'See [VCP docs][vcp] and <code>unclosed.\n\n[vcp]: https://example.com/vcp';
    for (const [label, parser] of createParsers()) {
        const tokens = parser.lexer(markdown);
        const guarded = guardOrphanInlineCodeTags(tokens);
        assert.equal(guarded, tokens, `${label}: must mutate tokens in place`);
        const html = parser.parser(guarded);
        assert.match(html, /<a href="https:\/\/example\.com\/vcp">VCP docs<\/a>/, label);
        assert.match(html, /&lt;code&gt;unclosed\./, label);
    }
});

test('falls back cleanly to parse() when stub parser lacks lexer/parser or registers hooks/walkTokens/async', () => {
    const calls = [];
    const stub = {
        parse(text, options) {
            calls.push({ text, options });
            return `<stub>${text}</stub>`;
        },
    };
    assert.equal(parseMarkdownWithInlineTagGuard(stub, 'hi'), '<stub>hi</stub>');
    assert.deepEqual(calls[0], { text: 'hi', options: undefined });

    const opts = { breaks: false };
    assert.equal(parseMarkdownWithInlineTagGuard(stub, 'yo', opts), '<stub>yo</stub>');
    assert.deepEqual(calls[1], { text: 'yo', options: opts });

    const withHooks = {
        defaults: { hooks: {} },
        lexer() { throw new Error('must not call lexer'); },
        parser() { throw new Error('must not call parser'); },
        parse(text) { return `<hooks>${text}</hooks>`; },
    };
    assert.equal(parseMarkdownWithInlineTagGuard(withHooks, 'ok'), '<hooks>ok</hooks>');

    const withAsync = {
        defaults: { async: true },
        lexer() { throw new Error('must not call lexer'); },
        parser() { throw new Error('must not call parser'); },
        parse(text) { return `<async>${text}</async>`; },
    };
    assert.equal(parseMarkdownWithInlineTagGuard(withAsync, 'ok'), '<async>ok</async>');

    const withCallOptions = {
        defaults: {},
        lexer() { throw new Error('must not call lexer'); },
        parser() { throw new Error('must not call parser'); },
        parse(text) { return `<fallback>${text}</fallback>`; },
    };
    assert.equal(parseMarkdownWithInlineTagGuard(withCallOptions, 'h', { hooks: {} }), '<fallback>h</fallback>');
    assert.equal(parseMarkdownWithInlineTagGuard(withCallOptions, 'w', { walkTokens() {} }), '<fallback>w</fallback>');
    assert.equal(parseMarkdownWithInlineTagGuard(withCallOptions, 's', { silent: true }), '<fallback>s</fallback>');

    const withDefaultSilent = {
        defaults: { silent: true },
        lexer() { throw new Error('must not call lexer'); },
        parser() { throw new Error('must not call parser'); },
        parse(text) { return `<silent>${text}</silent>`; },
    };
    assert.equal(parseMarkdownWithInlineTagGuard(withDefaultSilent, 'ok'), '<silent>ok</silent>');

    const callableParser = function markedCallable() {};
    callableParser.lexer = (text) => realm.marked.lexer(text);
    callableParser.parser = (tokens) => realm.marked.parser(tokens);
    callableParser.parse = (text) => realm.marked.parse(text);
    assert.match(parseMarkdownWithInlineTagGuard(callableParser, 'a <code>unclosed'), /&lt;code&gt;unclosed/);
});

test('does not mutate markedInstance.defaults.renderer so worker eligibility stays intact', () => {
    for (const [label, parser] of createParsers()) {
        assert.equal(parser.defaults.renderer, null, `${label}: renderer starts null`);
        const html = parseMarkdownWithInlineTagGuard(parser, 'hello <code>world');
        assert.match(html, /&lt;code&gt;world/, label);
        assert.equal(parser.defaults.renderer, null, `${label}: renderer must stay null after guard`);
    }
});
