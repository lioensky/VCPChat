import test from 'node:test';
import assert from 'node:assert/strict';
import { Marked } from 'marked';
import { createContentPipeline, PIPELINE_MODES } from '../modules/renderer/contentPipeline.js';
import { TOOL_RESULT_START_MARKER, TOOL_RESULT_END_MARKER } from '../modules/renderer/toolResultRegions.js';

test('content pipeline keeps thought, tool, request and code protocols ordered and isolated', () => {
    const pipeline = createContentPipeline({
        getToolResultRegex: () => /\[RESULT:[\s\S]*?\]/g,
        getToolRequestRegex: () => /<<<\[TOOL_REQUEST\]>>>[\s\S]*?<<<\[END_TOOL_REQUEST\]>>>/g,
        getCodeFenceRegex: () => /```[\s\S]*?```/g,
        processStartEndMarkers: value => value.replace('「始」', '<START>').replace('「末」', '<END>')
    });
    const toolResult = `${TOOL_RESULT_START_MARKER} **raw tool output** ${TOOL_RESULT_END_MARKER}`;
    const input = [
        '<think>\nprivate reasoning\n</think>',
        toolResult,
        '<<<[TOOL_REQUEST]>>> tool_name:「始」Demo「末」 <<<[END_TOOL_REQUEST]>>>',
        '```js\nconst marker = "not a tool result";\n```'
    ].join('\n');
    const result = pipeline.process(input, { mode: PIPELINE_MODES.FULL_RENDER });
    assert.equal(result.state.thoughtChainMap.size, 1);
    assert.equal(result.state.toolResultMap.size, 1);
    assert.equal(result.state.toolRequestMap.size, 1);
    assert.equal(result.state.codeBlockMap.size, 1);
    assert.deepEqual(result.meta.stepsApplied.slice(0, 6), [
        'strip-persona-backfill-tail',
        'strip-emotion-tags',
        'normalize-emoticon-urls',
        'protect-thought-chains',
        'protect-tool-results',
        'protect-tool-requests'
    ]);
    assert.match(result.state.toolRequestMap.values().next().value, /<START>Demo<END>/);
    const [toolResultPlaceholder, protectedToolResult] = result.state.toolResultMap.entries().next().value;
    assert.equal(protectedToolResult, toolResult);
    assert.ok(result.text.includes(toolResultPlaceholder));
    assert.ok(!result.text.includes(toolResult));
});

test('stream-fast protocol path is intentionally lightweight and does not create protection maps', () => {
    const pipeline = createContentPipeline({
        getToolResultRegex: () => /\[RESULT:[\s\S]*?\]/g,
        getCodeFenceRegex: () => /```[\s\S]*?```/g
    });
    const result = pipeline.process('[RESULT: partial]', { mode: PIPELINE_MODES.STREAM_FAST });
    assert.equal(result.state.toolResultMap, null);
    assert.equal(result.state.codeBlockMap, null);
    assert.deepEqual(result.meta.stepsApplied, [
        'strip-persona-backfill-tail',
        'strip-emotion-tags',
        'normalize-emoticon-urls',
        'protect-code-blocks',
        'deindent-misinterpreted-code-blocks',
        'apply-common-content-processors',
        'normalize-adjacent-bold-boundaries',
        'restore-code-blocks'
    ]);
});

test('emotion tags never reach the rendered text, while tool results and code keep them as data', () => {
    const pipeline = createContentPipeline({
        getToolResultRegex: () => /\[\[VCP调用结果信息汇总:[\s\S]*?VCP调用结果结束\]\]/g,
        getCodeFenceRegex: () => /```[\s\S]*?```/g
    });
    const reply = '<!--emo:happy 0.8-->你好！\n```\n<!--emo:sad-->\n```\n'
        + '[[VCP调用结果信息汇总:\n内容: <!--emo:angry-->\nVCP调用结果结束]]\n<!--emo:shy-->再见';
    const full = pipeline.process(reply, { mode: PIPELINE_MODES.FULL_RENDER });
    assert.ok(!full.text.includes('emo:happy'));
    assert.ok(!full.text.includes('emo:shy'));
    assert.ok(full.text.includes('你好！'));
    const [, toolResult] = full.state.toolResultMap.entries().next().value;
    assert.match(toolResult, /emo:angry/);
    assert.ok(full.text.includes('<!--emo:sad-->'), 'code keeps the tag');

    const stream = pipeline.process('好的呀<!--emo:exc', { mode: PIPELINE_MODES.STREAM_FAST });
    assert.equal(stream.text, '好的呀');
});

test('assistant reply address is display-only and hidden only as a complete terminal footer', () => {
    const pipeline = createContentPipeline({
        getToolResultRegex: () => /unused/g,
    });
    const footer = '[该发言发送自topic_1794289544422话题]';
    const raw = `正文\n\n${footer}\r\n`;
    const render = (text, messageRole = 'assistant') =>
        pipeline.process(text, { mode: PIPELINE_MODES.FULL_RENDER, messageRole });
    assert.equal(render(raw).text, '正文');
    assert.equal(raw, `正文\n\n${footer}\r\n`, 'source remains unchanged');
    assert.equal(render(raw, 'user').text, raw);
    assert.equal(render(raw, 'system').text, raw);
    assert.equal(render(`${footer}\n后续正文`).text, `${footer}\n后续正文`);
    assert.equal(render(`正文\n[该发言发送自topic_123话题`).text, '正文\n[该发言发送自topic_123话题');
    assert.equal(render(footer).text, '');
    assert.equal(render('正文\n[该发言发送自topic_123_ab-c话题]').text, '正文');
    const code = `\`\`\`text\n${footer}\n\`\`\``;
    assert.equal(render(code).text, code);
    const inline = `示例：\`${footer}\``;
    assert.equal(render(inline).text, inline);
    const tool = `${TOOL_RESULT_START_MARKER}\n${footer}\n${TOOL_RESULT_END_MARKER}`;
    assert.equal([...render(tool).state.toolResultMap.values()][0], tool);
});

test('a stray ** in one paragraph does not flip bold markers in later paragraphs', () => {
    const pipeline = createContentPipeline({
        getToolResultRegex: () => /unused/g,
    });
    const input = [
        '这个函数接受 **kwargs 形式的参数，调用时可以随意传关键字。',
        '',
        '1. **参数名**不能和位置参数重名。',
        '2. 传进来的是**字典**，顺序和调用时一致。',
    ].join('\n');
    for (const mode of [PIPELINE_MODES.FULL_RENDER, PIPELINE_MODES.STREAM_FAST]) {
        const html = new Marked({ gfm: true, breaks: true }).parse(pipeline.process(input, { mode }).text);
        const strong = [...html.matchAll(/<strong>([\s\S]*?)<\/strong>/g)].map(match => match[1]);
        assert.deepEqual(strong, ['参数名', '字典'], mode);
        assert.match(html, /接受 \*\*kwargs 形式/, 'the stray marker stays literal text');
    }
});

test('a raw <svg> with blank lines inside stays one picture through Markdown', async () => {
    const { compileRenderJob } = await import('../modules/renderer/renderWorkerRuntime.js');
    const svg = [
        '<svg viewBox="0 0 320 170" xmlns="http://www.w3.org/2000/svg">',
        '  <rect x="0" y="0" width="320" height="170" fill="#dde6f5"/>',
        '',
        '  <!-- 输出 -->',
        '  <text x="210" y="134">输出</text>',
        '  <rect x="190" y="106" width="110" height="44" fill="none" stroke="#d08f7f"/>',
        '</svg>',
    ].join('\n');
    const render = async text => (await compileRenderJob({ text, markdown: { gfm: true, breaks: true } })).parts.join('');

    const html = await render(`下面是示意图：\n\n${svg}\n\n图后面的**文字**。`);
    assert.ok(html.includes(svg), 'the svg source reaches the DOM unchanged');
    assert.doesNotMatch(html, /<p>\s*<text/, 'no svg element is wrapped in a paragraph');
    assert.match(html, /<strong>文字<\/strong>/, 'Markdown after the svg still renders');

    const pipeline = createContentPipeline({ getToolResultRegex: () => /unused/g });
    const sealed = text => pipeline.process(text, { mode: PIPELINE_MODES.FULL_RENDER }).state.rawScriptMap.size;
    assert.equal(sealed(`前文\n\n${svg}`), 1);
    assert.equal(sealed('前文\n\n<svg viewBox="0 0 10 10">\n  <rect/>\n\n  <text>写到一半'), 0, 'an unclosed svg (still streaming) is left as is');
    assert.equal(sealed('说起 <svg>\n\n标签时 </svg> 不算'), 0, 'an <svg> in the middle of a sentence is not a picture');
    assert.equal(sealed('<svg viewBox="0 0 9 9"><rect/></svg>'), 0, 'an svg without blank lines is already kept whole by marked');
    assert.equal(sealed(`\`\`\`html\n${svg}\n\`\`\``), 0, 'an svg inside a code fence stays code');
    const script = `<script>\nconst icon = \`\n${svg}\`;\n</script>`;
    const result = pipeline.process(script, { mode: PIPELINE_MODES.FULL_RENDER });
    assert.deepEqual([...result.state.rawScriptMap.values()], [script], 'an svg inside a script stays part of the script');
    const nested = '<svg viewBox="0 0 9 9"><svg x="1"><rect/></svg>\n\n<text>外层</text></svg>';
    assert.ok((await render(nested)).includes(nested), 'a nested <svg> does not end the outer one early');
});

test('bold boundary normalization never injects HTML comments into LaTeX math (E^{**} double-dual regression)', async () => {
    const fs = await import('node:fs');
    const vm = await import('node:vm');
    const { JSDOM } = await import('jsdom');
    const { compileRenderJob } = await import('../modules/renderer/renderWorkerRuntime.js');
    const { createMathRenderer } = await import('../modules/renderer/mathRenderer.js');
    const { applyMarkdownPolicy } = await import('../modules/renderer/markdownPolicy.js');

    const realm = vm.createContext({});
    vm.runInContext(fs.readFileSync(new URL('../vendor/marked.min.js', import.meta.url), 'utf8'), realm);
    const vendorParser = applyMarkdownPolicy(new realm.marked.Marked({ gfm: true, breaks: true }));

    // Verbatim no-blank-line multi-formula passage from topic_1794355356389 Floor #6
    const passage = [
        String.raw`同理，当 \(E\) 不是自反空间（即 \(J(E) \subsetneqq E^{**}\)）时，实数列都收敛于 \(\Phi(f)\)，也就是说：`,
        String.raw`\[\Phi \in E^{**} \quad \text{是必然存在的！}\]`,
        String.raw`**但是！！** 因为 \(E\) 不自反（\(J(E) \subsetneqq E^{**}\)），这个跑出来的极限泛函 \(\Phi \in E^{**}\) 极可能掉在 \(E^{**} \setminus J(E)\) 里（**不在原空间 \(E\) 中**）！`,
        String.raw`它掉进了更大的空间 \(B[0,1] \subset C[0,1]^{**}\) 里，这就是**“弱基本列未必弱收敛”**的本质，同时满足**\(E^{**}\)**与**$F^{**}$**的保范嵌入！`,
    ].join('\n');

    const pipeline = createContentPipeline({ getToolResultRegex: () => /unused/g });
    for (const mode of [PIPELINE_MODES.FULL_RENDER, PIPELINE_MODES.STREAM_FAST]) {
        const processed = pipeline.process(passage, { mode }).text;
        assert.doesNotMatch(processed, /E\^\{\s*<!--|\*\*\s*<!--\s*-->\s*\}/, `${mode}: never injects <!-- --> inside E^{**}`);
        assert.match(processed, /这就是<!-- -->\*\*“弱基本列未必弱收敛”\*\*<!-- -->的本质/, `${mode}: still rescues CJK adjacent quoted bold`);
    }

    const compiled = await compileRenderJob({ text: passage, role: 'assistant', markdown: { gfm: true, breaks: true } });
    const html = compiled.parts.join('');
    assert.doesNotMatch(html, /&lt;!--|--&gt;/, 'compiled HTML must contain zero escaped comment fragments');
    assert.match(html, /<strong>“弱基本列未必弱收敛”<\/strong>/);

    const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', { runScripts: 'outside-only' });
    dom.window.eval(fs.readFileSync(new URL('../vendor/katex.min.js', import.meta.url), 'utf8'));
    const root = dom.window.document.getElementById('root');
    root.innerHTML = html;
    const mathRenderer = createMathRenderer();
    mathRenderer.processSync(root);
    const annotations = [...root.querySelectorAll('.katex annotation')].map(n => n.textContent);
    assert.equal(root.querySelector('.katex-error'), null);
    assert.equal(annotations.some(a => a.includes('<!--') || a.includes('-->')), false);
    assert.ok(annotations.includes(String.raw`J(E) \subsetneqq E^{**}`));
    assert.ok(annotations.includes(String.raw`\Phi \in E^{**} \quad \text{是必然存在的！}`));
    assert.ok(annotations.includes(String.raw`E^{**} \setminus J(E)`));
    assert.ok(annotations.includes(String.raw`B[0,1] \subset C[0,1]^{**}`));
    assert.ok(annotations.includes('E^{**}'));
    assert.ok(annotations.includes('F^{**}'));
    mathRenderer.dispose();
    dom.window.close();

    // Verify vendor Marked 18.4.2 parity on stream-fast output as well
    const streamHtml = vendorParser.parse(pipeline.process(passage, { mode: PIPELINE_MODES.STREAM_FAST }).text);
    assert.match(streamHtml, /<strong>“弱基本列未必弱收敛”<\/strong>/);
});

test('bold boundary normalization converges strictly to CommonMark flanking failures and isolates blocks, tables, HTML, code, URLs, and surrogates', async () => {
    const fs = await import('node:fs');
    const vm = await import('node:vm');
    const { applyMarkdownPolicy } = await import('../modules/renderer/markdownPolicy.js');

    const realm = vm.createContext({});
    vm.runInContext(fs.readFileSync(new URL('../vendor/marked.min.js', import.meta.url), 'utf8'), realm);
    const parsers = [
        ['worker marked', applyMarkdownPolicy(new Marked({ gfm: true, breaks: true }))],
        ['vendor marked', applyMarkdownPolicy(new realm.marked.Marked({ gfm: true, breaks: true }))],
    ];
    const pipeline = createContentPipeline({ getToolResultRegex: () => /unused/g });

    // 1. Plain intraword bold needs zero comments; arithmetic / mask / escaped asterisks stay untouched
    assert.equal(pipeline.process('中文**文字**中文与2**10 + 3**10及密码****abc与\\**字面量\\**').text,
        '中文**文字**中文与2**10 + 3**10及密码****abc与\\**字面量\\**');

    // 2. Classic adjacent quoted bolds, inner literal single asterisk (弱*收敛), suffix-only punctuation (50% / Flowlock / C++), non-math prices ($10..$20), and Emoji surrogates
    const prose = [
        '**“文字a”**文字b**""文字c""**',
        '性质：**弱*收敛**详见**“定理 2”**说明，比例提高**50%**以上，关于**心流锁（Flowlock）**的调用与**C++**实现。',
        '价格 $10，享受**“五折优惠”**活动，$20 封顶；符号🔥**“火精”**🔥与中文**🔥**中文及***“粗斜体”***文字。',
        '链接[**“官方文档”**](https://example.com/a**b/c**d)说明，以及哨兵字面量 %%VCP_BOLD_ATM_0%% 碰撞免疫。',
    ].join('\n\n');
    const normalizedProse = pipeline.process(prose, { mode: PIPELINE_MODES.FULL_RENDER }).text;
    assert.ok(normalizedProse.includes('https://example.com/a**b/c**d'), 'URL with ** must remain untouched');
    assert.ok(normalizedProse.includes('%%VCP_BOLD_ATM_0%%'), 'literal sentinel in input must remain untouched');

    for (const [label, parser] of parsers) {
        const html = parser.parse(normalizedProse);
        const strongs = [...html.matchAll(/<strong>([\s\S]*?)<\/strong>/g)].map(m => m[1]);
        assert.deepEqual(strongs, [
            '“文字a”',
            '&quot;&quot;文字c&quot;&quot;',
            '弱*收敛',
            '“定理 2”',
            '50%',
            '心流锁（Flowlock）',
            'C++',
            '“五折优惠”',
            '“火精”',
            '🔥',
            '“粗斜体”',
            '“官方文档”',
        ], label);
        assert.match(html, /<em><strong>“粗斜体”<\/strong><\/em>/, label);
    }

    // 3. Block boundaries (no-blank-line list items, GFM table cells, fenced code blocks) isolate stray **kwargs
    const scoped = [
        '1. 接受 **kwargs 参数',
        '2. 详见**“关键字参数”**章节',
        '```python',
        'def f(**kwargs): return 2**10',
        '```',
        '3. 返回**“字典对象”**结果',
        '',
        '| 签名 | 说明 |',
        '| --- | --- |',
        '| def g(**kwargs) | 支持**“动态透传”**机制 |',
    ].join('\n');
    for (const [label, parser] of parsers) {
        const html = parser.parse(pipeline.process(scoped).text);
        const strongs = [...html.matchAll(/<strong>([\s\S]*?)<\/strong>/g)].map(m => m[1]);
        assert.deepEqual(strongs, ['“关键字参数”', '“字典对象”', '“动态透传”'], label);
    }

    // 4. Nested shield unwrapping: <pre> containing backtick template literal alongside prose bold, and LaTeX containing paired grave accents (\`a ... \`e)
    const preWithBacktick = '<pre>\nconst tag = `hello`;\n</pre>\n\n详见**“权限标签”**规范与 \\(\\text{Arzel\\`a 与 Poincar\\`e 空间 } E^{**}\\)。';
    const preOut = pipeline.process(preWithBacktick, { mode: PIPELINE_MODES.FULL_RENDER }).text;
    assert.doesNotMatch(preOut, /%%(?:VCP_BOLD_|CODEFENCE_FOR_LATEX_)|__VCP_CODE_BLOCK_PLACEHOLDER_/);
    assert.ok(preOut.includes('const tag = `hello`;'));
    assert.match(new Marked({ gfm: true }).parse(preOut), /<strong>“权限标签”<\/strong>/);

    const { compileRenderJob } = await import('../modules/renderer/renderWorkerRuntime.js');
    const compiledGrave = (await compileRenderJob({ text: preWithBacktick, role: 'assistant', markdown: { gfm: true } })).parts.join('');
    assert.doesNotMatch(compiledGrave, /CODEFENCE_FOR_LATEX_|LATEX_BLOCK_|VCP_BOLD_/);

    // 5. Display \[...\] closed before </p> or </li> inside HTML islands, and unclosed \( typos (e.g. \(a=b$), never swallow later $$...$$ blocks
    const htmlIslandDisplayMath = '<p>\n\\[\nE^{**} = (E^*)^*\n\\]</p>\n\n$$\\Phi \\in E^{**}$$\n\n笔误 \\(l=1$ 后接\n\n$$C_1 = 2$$\n\n与 \\(3\\times 3\\)。';
    const compiledIsland = (await compileRenderJob({ text: htmlIslandDisplayMath, role: 'assistant', markdown: { gfm: true } })).parts.join('');
    assert.doesNotMatch(compiledIsland, /LATEX_BLOCK_|CODEFENCE_FOR_LATEX_|VCP_BOLD_/);
    assert.ok(compiledIsland.includes('$$\\Phi \\in E^{**}$$'));
    assert.ok(compiledIsland.includes('$$C_1 = 2$$'));
    assert.ok(compiledIsland.includes('\\(3\\times 3\\)'));
});
