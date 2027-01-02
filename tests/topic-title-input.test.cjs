'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { boundBubbleText, cleanGeneratedTopicTitle, isUntitled } = require('../modules/shared/topicTitleInput');
const { cleanTitle } = require('../modules/services/topicAutoTitle');
const { cleanSummarizedTitle, generateTitleForHistory } = require('../Groupmodules/topicTitleManager');

test('bubble budget preserves exact limits and Unicode code points', () => {
    assert.equal(boundBubbleText('😀'.repeat(500)), '😀'.repeat(500));
    assert.equal(boundBubbleText('😀'.repeat(501)), '😀'.repeat(499) + '…');
    assert.equal(boundBubbleText({ text: 123 }), '');
    const richHtml = '<!-- header --><div id="vcp-root" style="padding:20px"><style>.a{color:#fff}</style><h1>真实主题 Vec<u8></h1></div>';
    assert.equal(boundBubbleText(richHtml), '真实主题 Vec<u8>');
});

test('only empty and known placeholder titles are untitled', () => {
    for (const title of [undefined, '', '  ', '主要对话', '新话题 1', '新话题 00:45:00', '新话题 上午00:45:00', '新话题 12:45:00 AM', '未命名话题']) {
        assert.equal(isUntitled(title, 'agent'), true, String(title));
    }
    assert.equal(isUntitled('主要群聊', 'group'), true);
    for (const title of ['新话题设计复盘', '主要群聊', '归档', '关于 "问题" (备用)']) {
        assert.equal(isUntitled(title, 'agent'), false, title);
    }
});

test('group title request bounds each bubble and shares the budget with attachment excerpts', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => ({
        ok: true, json: async () => ({ choices: [{ message: { content: '讨论记录' } }] }),
    }));
    assert.equal(await generateTitleForHistory([
        { role: 'user', name: '甲', content: { text: '甲'.repeat(5000) } },
        { role: 'assistant', name: '乙', content: '乙'.repeat(5000) },
        { role: 'assistant', isThinking: true, content: 'not included' },
        { role: 'user', name: '丙', content: '见附件', attachments: [{ name: '纪要.txt', internalPath: 'PRIVATE_PATH', extractedText: '丙'.repeat(5000) }] },
        { role: 'assistant', name: '丁', content: '原样' },
    ], { vcpUrl: 'https://vcpchat.test' }), '讨论记录');
    const { messages } = JSON.parse(fetch.mock.calls[0].arguments[1].body);
    const actual = messages[1].content;
    const attachmentIntro = '见附件\n\n[附加文件: 纪要.txt]\n';
    assert.equal(actual, [
        `甲: ${'甲'.repeat(499)}…`,
        `乙: ${'乙'.repeat(499)}…`,
        `丙: ${attachmentIntro}${'丙'.repeat(499 - attachmentIntro.length)}…`,
        '丁: 原样',
    ].join('\n\n'));
});

test('unified title sanitizer preserves technical symbols, version numbers, spaces, and prefix-like words across auto and manual flows (#628)', () => {
    const cases = [
        ['C++ 入门', 'C++ 入门'],
        ['C# 入门', 'C# 入门'],
        ['VS Code 设置', 'VS Code 设置'],
        ['1.2.3 版本排查', '1.2.3 版本排查'],
        ['标题生成异常排查', '标题生成异常排查'],
        ['TitleCase 修复', 'TitleCase 修复'],
        ['标题：缓存排查', '缓存排查'],
        ['1. 标题：“C++20 / C# 异步”！', 'C++20 / C# 异'],
        ['<think>1. C# 还是 C++</think>\n2. Node.js 18.2 升级。\n补充说明', 'Node.js 18.2'],
        ['.NET 8 迁移实战.', '.NET 8 迁移实战'],
        ['```\nUTF-8 编码修复\n```', 'UTF-8 编码修复'],
    ];
    for (const [raw, expectedAuto] of cases) {
        assert.equal(cleanTitle(raw), expectedAuto, `auto cleanTitle(${JSON.stringify(raw)})`);
    }
    // Same semantics across auto-naming and manual regenerate for non-truncated titles
    for (const [raw, expected] of cases.slice(0, 7)) {
        assert.equal(cleanSummarizedTitle(raw), expected, `manual cleanSummarizedTitle(${JSON.stringify(raw)})`);
    }
    assert.equal(cleanTitle('---'), null);
    assert.equal(cleanSummarizedTitle('---'), 'AI总结话题');
    // chatHandlers 单聊手动重生成标题复用 generateTitleForHistory -> cleanSummarizedTitle：单聊/群聊默认占位词均须拦截
    assert.equal(cleanSummarizedTitle('主要对话'), 'AI总结话题');
    assert.equal(cleanSummarizedTitle('标题：主要对话'), 'AI总结话题');
    assert.equal(cleanTitle('主要群聊'), null);
    assert.equal(cleanGeneratedTopicTitle('<think>未闭合思考块', { maxCodePoints: 15 }), null);
});