'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { boundBubbleText, isUntitled } = require('../modules/shared/topicTitleInput');
const { generateTitleForHistory } = require('../Groupmodules/topicTitleManager');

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