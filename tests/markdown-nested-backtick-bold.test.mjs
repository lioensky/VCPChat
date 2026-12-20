import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { applyMarkdownPolicy } from '../modules/renderer/markdownPolicy.js';
import { createContentPipeline, PIPELINE_MODES } from '../modules/renderer/contentPipeline.js';
import { createContentProcessor } from '../modules/renderer/contentProcessor.js';

const realm = vm.createContext({});
vm.runInContext(fs.readFileSync(new URL('../vendor/marked.min.js', import.meta.url), 'utf8'), realm);

function createVendorParser() {
    return applyMarkdownPolicy(new realm.marked.Marked({ gfm: true, breaks: true }));
}

test('vendor marked keeps bold and following inline codespans intact when nested backticks appear inside bold', () => {
    const parser = createVendorParser();
    const markdown = [
        '- `LinuxShellExecutor` 之所以变 SQL，是因为它吐出的围栏是**无语言标记的 ` ``` `**，渲染成没有 `language-*` 的 `<pre><code>`，触发了 `hljs.highlightAuto()` 瞎猜。',
        '- 如果直接跳过整个 `.vcp-tool-result-bubble`，那么 **`fenceCompleteHtmlToolResult()` 自动包出来的 ` ```html `、`ToolCallRecordQuery` 的 ` ```json `、以及带明确 ` ```js ` / ` ```python ` 的文件查看结果也会全部失去高亮！**',
        '- **更好的修法**：在 `.vcp-tool-result-bubble` 内只禁用 `highlightAuto()`。',
    ].join('\n');

    const html = parser.parse(markdown);
    assert.match(html, /<strong>无语言标记的 <code>```<\/code><\/strong>/);
    assert.match(html, /<code>language-\*<\/code>/);
    assert.match(html, /<code>&lt;pre&gt;&lt;code&gt;<\/code>/);
    assert.match(html, /<code>hljs\.highlightAuto\(\)<\/code>/);
    assert.doesNotMatch(html, /<pre><code>/);
});

test('vendor marked handles nested backticks inside bold after content pipeline bold-boundary normalization', () => {
    const parser = createVendorParser();
    const processor = createContentProcessor();
    const pipeline = createContentPipeline({
        applyContentProcessors: (text) => processor.applyContentProcessors(text),
    });
    const markdown = [
        '- 吐出的围栏是**无语言标记的 ` ``` `**，渲染成没有 `language-*` 的 `<pre><code>`，触发了 `hljs.highlightAuto()`。',
        '- 下行列表项不得被幽灵 `<code>` 包裹。',
    ].join('\n');

    const result = pipeline.process(markdown, {
        mode: PIPELINE_MODES.FULL_RENDER,
    });
    const html = parser.parse(result.text);

    assert.match(html, /<strong>无语言标记的 <code>```<\/code><\/strong>/);
    assert.match(html, /<code>language-\*<\/code>/);
    assert.match(html, /<code>&lt;pre&gt;&lt;code&gt;<\/code>/);
    assert.doesNotMatch(html, /<pre><code>/);
});

test('vendor marked handles double and triple nested backtick spans next to asterisk inline code', () => {
    const parser = createVendorParser();
    const html1 = parser.parse('a **b ` ``` `** d `e-*` f `<pre>`');
    assert.match(html1, /<strong>b <code>```<\/code><\/strong>/);
    assert.match(html1, /<code>e-\*<\/code>/);
    assert.match(html1, /<code>&lt;pre&gt;<\/code>/);

    const html2 = parser.parse('a **b ` `` `** d `e-*` f `<pre>`');
    assert.match(html2, /<strong>b <code>``<\/code><\/strong>/);
    assert.match(html2, /<code>e-\*<\/code>/);
    assert.match(html2, /<code>&lt;pre&gt;<\/code>/);
});
