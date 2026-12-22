import test from 'node:test';
import assert from 'node:assert/strict';
import {
    NON_COPYABLE_DOM_SELECTOR,
    extractRawMessageText,
    safeSliceCodePoints,
    boundTextWithHeadTail,
    applyStripRegexRules,
    stripVcpProtocolBlocks,
    projectMessagePlainText,
    extractCopyableMessageText
} from '../modules/shared/messagePlainText.mjs';

test('Stage 1 & 2: 剥离宿主工具批次与嵌套工具回执，同时严密保护反引号与代码围栏自指', () => {
    const raw = [
        '<<<[ROLE_DIVIDE_USER]>>>',
        '<<<[VCP_TOOL_BATCH_START:2026-12-22T19:53:42.723+08:00]>>>',
        '[本轮工具调用摘要:]',
        'FileOperator 调用成功 (记录ID: tcr-1)；PluginSourceViewer 调用成功。',
        '[本轮工具调用摘要结束]',
        '[[VCP调用结果信息汇总:',
        '- 工具名称: FileOperator',
        '- 返回内容: 外层读取到了源码字面量 [[VCP调用结果信息汇总: 内层假回执 VCP调用结果结束]] 以及未闭合反引号 `abc',
        'VCP调用结果结束]]',
        '<<<[VCP_TOOL_BATCH_END:2026-12-22T19:53:42.723+08:00]>>>',
        '<<<[END_ROLE_DIVIDE_USER]>>>',
        '<div id="vcp-root" style="padding:20px">',
        '<style>.card { color: #f3ead8; }</style>',
        '<p>我之前误用了 `<<<[TOOL_REQUEST]>>>` 与 `<<<DailyNoteStart>>>...<<<DailyNoteEnd>>>` 标记，实际上返回类型是 Promise<string> 与 Vec<u8>。</p>',
        '```ts',
        'const tpl = "<div class=\\"keep\\"><<<[TOOL_REQUEST]>>></div>";',
        '```',
        '</div>'
    ].join('\n');

    const stripped = projectMessagePlainText(raw, { toolMode: 'strip', imageMode: 'alt' });
    assert.doesNotMatch(stripped, /VCP_TOOL_BATCH|ROLE_DIVIDE|VCP调用结果|外层读取到了源码|\.card/);
    assert.match(stripped, /我之前误用了 `<<<\[TOOL_REQUEST\]>>>` 与 `<<<DailyNoteStart>>>\.\.\.<<<DailyNoteEnd>>>` 标记/);
    assert.match(stripped, /Promise<string> 与 Vec<u8>/);
    assert.match(stripped, /const tpl = "<div class=\\"keep\\"><<<\[TOOL_REQUEST\]>>>/);

    const summarized = projectMessagePlainText(raw, { toolMode: 'summary', imageMode: 'preserve-tag' });
    assert.match(summarized, /工具调用：FileOperator、PluginSourceViewer/);
    assert.match(summarized, /Promise<string> 与 Vec<u8>/);
});

test('Stage 3: 兼容古早工具语法演化态、二次实体转义协议头、DailyNote、Flowlock 与内联 Base64', () => {
    const raw = [
        '&lt;&lt;&lt;[TOOL_REQUEST]&gt;&gt;&gt;',
        'maid:{始}Nova{末},',
        'tool_name:{始escape}LegacySearch{末escape}',
        '<<[END_TOOL_REQUEST]>>>>',
        '<<<DailyNoteUpdateStart>>>私密日记增量<<<DailyNoteUpdateEnd>>>',
        '[[Flowlock::NextHeartbeat::30]]',
        '[[Flowlock::NextPrompt]]下一轮内部提示[[/Flowlock::NextPrompt]]',
        '<p>正文段落 <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAUA" alt="内联图" /> 结束。</p>'
    ].join('\n');

    const forJev = projectMessagePlainText(raw, { toolMode: 'strip', imageMode: 'alt' });
    assert.equal(forJev, '正文段落 [图片: 内联图] 结束。');

    const forOutline = projectMessagePlainText(raw, { toolMode: 'summary', imageMode: 'strip' });
    assert.match(forOutline, /工具调用：LegacySearch/);
    assert.doesNotMatch(forOutline, /私密日记|Flowlock|iVBORw0KGgo/);
});

test('Stage 4: 未闭合 <think>、<style>、<svg> 与 VCP元思考链的有界容错恢复', () => {
    // 1. 漏写 </think> 直接开始输出 vcp-root 卡片：剥离思考链并救回卡片正文
    const unclosedThinkWithCard = [
        '<think>',
        'Checking module dependency boundaries before rendering...',
        '<div id="vcp-root" class="reply-card">',
        '<h2>正式答复标题</h2>',
        '<p>这才是要展示给用户的正文！</p>',
        '</div>'
    ].join('\n');
    assert.equal(
        projectMessagePlainText(unclosedThinkWithCard),
        '正式答复标题\n\n这才是要展示给用户的正文！'
    );

    // 2. 流式中断停在半截 <style> 块且无后续正文：干净归零不漏 CSS
    const abortedStyle = '<div style="color:#fff"><style>\n@keyframes pulse { 0% { opacity: 1; } 50% { opacity: 0.4;';
    assert.equal(projectMessagePlainText(abortedStyle), '');

    // 3. 漏写 </style> 与 </svg> 但后续有 <p> 正文：有界止步救回正文
    const unclosedStyleAndSvg = '<style>.x{color:red}<svg><radialGradient id="g1"/><circle cx="1" cy="2"/><p>幸存正文</p>';
    assert.equal(projectMessagePlainText(unclosedStyleAndSvg), '幸存正文');

    // 4. 早期网关漏发开头 <think> 仅在首部残留孤立 </think>
    const danglingCloseThink = '一段前置内部推理草稿\n</think>\n真正的对外回复。';
    assert.equal(projectMessagePlainText(danglingCloseThink), '真正的对外回复。');
});

test('Stage 5: ```html 整卡视觉外壳自动拆封，而普通代码围栏原样保留', () => {
    const fencedVisualCard = [
        '```html',
        '<div id="vcp-root"><style>.box{padding:8px}</style><p>卡片内部问候语</p></div>',
        '```'
    ].join('\n');
    assert.equal(projectMessagePlainText(fencedVisualCard), '卡片内部问候语');
});

test('DOM 复制统一入口：有 DOM 与无 DOM 回退输出一致，且保留 Mermaid 节点并剔除全部协议气泡', () => {
    const removableSelectorsMatched = [];
    const fakeDom = {
        cloneNode(deep) {
            assert.equal(deep, true);
            return {
                querySelectorAll(selector) {
                    assert.equal(selector, NON_COPYABLE_DOM_SELECTOR);
                    assert.equal(selector.includes('[data-vcp-block-type="mermaid"]'), false);
                    return [
                        { remove() { removableSelectorsMatched.push('removed-1'); } },
                        { remove() { removableSelectorsMatched.push('removed-2'); } }
                    ];
                },
                innerText: '第一段可见正文\n<<<[ROLE_DIVIDE_USER]>>>\n[本轮工具调用摘要:]残留未渲染摘要[本轮工具调用摘要结束]\n\n\n\n第二段可见正文'
            };
        }
    };

    const fromDom = extractCopyableMessageText({
        contentElement: fakeDom,
        rawContent: '不应走回退'
    });
    assert.equal(removableSelectorsMatched.length, 2);
    assert.equal(fromDom, '第一段可见正文\n\n第二段可见正文');

    const fromFallback = extractCopyableMessageText({
        contentElement: null,
        rawContent: {
            text: '<div id="vcp-root"><style>.a{}</style><p>第一段可见正文</p><<<[TOOL_REQUEST]>>>tool_name:「始」X「末」<<<[END_TOOL_REQUEST]>>><p>第二段可见正文</p></div>'
        }
    });
    assert.equal(fromFallback, '第一段可见正文\n第二段可见正文');
});

test('UTF-16 代理对安全截断与 stripRegexes 作用域过滤', () => {
    const emojiStr = '🚀📦🔧'.repeat(10);
    const sliced = safeSliceCodePoints(emojiStr, 5);
    assert.equal(Array.from(sliced).length, 5);
    assert.equal(sliced, '🚀📦🔧🚀…');

    const bounded = boundTextWithHeadTail('甲'.repeat(50) + '🚀'.repeat(40) + '乙'.repeat(50), 40);
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(bounded), false);

    const rules = [
        { enabled: true, findPattern: '/【[^】]+】/g', replaceWith: '', applyToContext: true, applyToRoles: ['assistant'] },
        { enabled: true, findPattern: '不应触发前端专属规则', replaceWith: 'ERR', applyToContext: false, applyToFrontend: true, applyToRoles: ['assistant'] }
    ];
    const cleaned = projectMessagePlainText('系统就绪！【状态徽章】不应触发前端专属规则', {
        stripRegexes: rules,
        role: 'assistant',
        regexScope: 'context'
    });
    assert.equal(cleaned, '系统就绪！不应触发前端专属规则');
    assert.equal(extractRawMessageText([{ type: 'text', text: '多模态A' }, { type: 'image_url', url: 'x' }, { type: 'text', text: '多模态B' }]), '多模态A\n多模态B');
    assert.equal(typeof stripVcpProtocolBlocks, 'function');
    assert.equal(typeof applyStripRegexRules, 'function');
});
