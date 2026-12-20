import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/document-content-fixture.mjs';

test('reading mode restores cards after Markdown without nested code or visible record IDs', () => {
    const { root, surface, close } = fixture();
    try {
        const id = '2026-10-29T12:51:34.979Z';
        const text = [
            '# 前文', '',
            `<<<[VCP_TOOL_BATCH_START:${id}]>>>`,
            '[[VCP调用结果信息汇总:',
            '- 工具名称: PowerShellExecutor',
            '- 执行状态: SUCCESS',
            '- 返回内容: 正常段落',
            '',
            '| A | B |', '| --- | --- |', '| 1 | 2 |',
            '', '```js', 'const value = 1;', '```',
            'VCP调用结果结束]]',
            '[本轮工具调用摘要:]PowerShellExecutor 调用成功 (记录ID: tcr-example)。[本轮工具调用摘要结束]',
            `<<<[VCP_TOOL_BATCH_END:${id}]>>>`,
            '', '## 后文',
        ].join('\n');
        surface.mount(text);
        const card = root.querySelector('.vcp-tool-result-bubble');
        assert.ok(card);
        assert.equal(card.closest('pre, code'), null);
        assert.equal(root.querySelector('pre pre, code code'), null);
        assert.equal(root.querySelectorAll('pre').length, 1);
        assert.equal(card.querySelectorAll('table').length, 1);
        assert.match(card.querySelector('pre code').textContent, /const value = 1/);
        assert.equal(root.querySelectorAll('.vcp-tool-call-summary-chip.status-success').length, 1);
        assert.doesNotMatch(root.textContent, /tcr-example|VCP_TOOL_BATCH|VCPVIEWERBATCH/);
        assert.match(root.querySelector('h2').textContent, /后文/);
        assert.match(text, /tcr-example/);
        const receipt = text.slice(text.indexOf('<<<[VCP_TOOL_BATCH_START:'), text.indexOf('<<<[VCP_TOOL_BATCH_END:') + `<<<[VCP_TOOL_BATCH_END:${id}]>>>`.length);
        for (const opener of ['```js\nopen', '<!-- open', '<pre>open', '<div><b>open']) {
            surface.mount(opener + '\n' + receipt + '\n\n## 独立后文');
            assert.ok(root.querySelector('.vcp-tool-result-bubble'), opener);
            assert.equal(root.querySelector('.vcp-tool-result-bubble').closest('pre, code, b'), null, opener);
            assert.equal(root.querySelector('h2')?.textContent, '独立后文', opener);
        }
    } finally {
        close();
    }
});

test('reading mode keeps FC order, tool-only messages, and legacy tool requests', () => {
    const { root, surface, close } = fixture();
    try {
        const call = { id: 'call-one', function: { name: 'vcptools', arguments: JSON.stringify({ tool_name: 'Example', text: '<script>test</script>' }) } };
        const previous = surface.mount('', { assistantSegments: [{ tool_calls: [call] }] });
        assert.equal(root.querySelector('.vcp-hosted-tool-call .vcp-tool-name-highlight')?.textContent, 'Example');
        assert.match(root.querySelector('.vcp-tool-details')?.textContent, /<script>test<\/script>/);
        assert.equal(root.querySelector('script'), null);
        surface.mount('# 前文\n# 后文', { assistantSegments: [{ content: '# 前文\n' }, { tool_calls: [call] }, { content: '# 后文' }] });
        assert.deepEqual([...root.children].map(node => node.dataset.vcpToolCallId || node.textContent), ['前文', 'call-one', '后文']);
        assert.equal(previous(), false);
        surface.mount(['<<<[TOOL_REQUEST]>>>', 'JEV:「始」请使用 {联网搜索} 中的 `VSearch` 搜索【示例】「末」', '<<<[END_TOOL_REQUEST]>>>', '', '<<<[TOOL_REQUEST]>>>', 'tool_name:「始」Example「末」', '<<<[END_TOOL_REQUEST]>>>'].join('\n'));
        assert.ok(root.querySelector('.vcp-jev-tool-use-bubble .vcp-tool-details > pre'));
        assert.ok(root.querySelector('[data-vcp-block-type="tool-use"] .vcp-tool-details > pre'));
    } finally { close(); }
});

test('static mounts invalidate pending math and reuse an unchanged clean template', async () => {
    const { root, surface, window, close } = fixture();
    try {
        let parses = 0;
        const parse = window.marked.parse.bind(window.marked);
        const lexer = window.marked.lexer.bind(window.marked);
        window.marked.parse = (...args) => { parses++; return parse(...args); };
        window.marked.lexer = (...args) => { parses++; return lexer(...args); };
        const old = surface.mount('旧 $x$');
        const current = surface.mount('旧 $x$');
        assert.equal(parses, 1);
        surface.clear();
        await surface.renderMath(current);
        assert.equal(old(), false);
        assert.equal(current(), false);
        assert.equal(root.childNodes.length, 0);
    } finally { close(); }
});

test('chat font presets and text-viewer shell align with main chat styling contract', async () => {
    const { applyChatFontVariables } = await import('../modules/shared/chatFontPresets.js');
    const styleMap = new Map();
    const fakeRootStyle = {
        setProperty: (k, v) => styleMap.set(k, v),
    };
    const applied = applyChatFontVariables(fakeRootStyle, {
        chatFontPreset: 'system',
        chatCodeFontPreset: 'consolas',
    });
    assert.ok(applied.chatFontFamily.includes('Segoe UI'));
    assert.ok(applied.chatCodeFontFamily.includes('Consolas'));
    assert.equal(styleMap.get('--font-family-sans-serif'), applied.chatFontFamily);
    assert.equal(styleMap.get('--vcp-chat-font-family'), applied.chatFontFamily);
    assert.equal(styleMap.get('--font-family-monospace'), applied.chatCodeFontFamily);
    assert.equal(styleMap.get('--vcp-chat-code-font-family'), applied.chatCodeFontFamily);

    const custom = applyChatFontVariables(fakeRootStyle, {
        chatFontPreset: 'custom',
        chatFontCustom: '"Inter",\n"Noto Sans SC"',
        chatCodeFontPreset: 'custom',
        chatCodeFontCustom: '"JetBrains Mono"',
    });
    assert.equal(custom.chatFontFamily, '"Inter", "Noto Sans SC"');
    assert.equal(custom.chatCodeFontFamily, '"JetBrains Mono"');

    const fs = await import('node:fs');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'modules', 'text-viewer.html'), 'utf8');
    assert.match(html, /<html[^>]+data-ui-mode="next"/);
    assert.match(html, /class="message-item assistant viewer-message-shell"/);
    assert.match(html, /class="content-container md-content"\s+id="textContent"/);
    assert.match(html, /<script src="ui-system\/appearance-engine\.js"><\/script>/);
});