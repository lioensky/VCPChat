import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createRequire } from 'node:module';
import { formatDailyNoteBody } from '../modules/chat/dailyNoteBody.js';
import { renderDailyNoteCard } from '../modules/renderer/dailyNoteCard.js';
import { createHostedToolCallCard } from '../modules/renderer/hostedToolCallRendering.js';
import { compileRenderJob } from '../modules/renderer/renderWorkerRuntime.js';
import { createCheckpointMessage } from '../modules/chat/contextCompactionPrompts.js';

const { marked } = createRequire(import.meta.url)('marked');

test('formatDailyNoteBody deduplicates trailing Tag line when external tag is provided', () => {
    assert.equal(
        formatDailyNoteBody('正文第一段\n\nTag: 进程与线程, IPC', '进程与线程, IPC'),
        '正文第一段\n\nTag:进程与线程, IPC'
    );
    assert.equal(
        formatDailyNoteBody('正文第一段\r\nTag: 旧标签\r\n\r\n', '新标签A, 新标签B'),
        '正文第一段\n\nTag:新标签A, 新标签B'
    );
    assert.equal(
        formatDailyNoteBody('正文第一段\nTag：全角旧标签', 'Tag: 新标签'),
        '正文第一段\n\nTag:新标签'
    );
    assert.equal(
        formatDailyNoteBody('正文第一段\nTag:', '补齐标签'),
        '正文第一段\n\nTag:补齐标签'
    );
    assert.equal(
        formatDailyNoteBody('Tag: 仅标签行', '替换标签', '[日记内容解析失败]'),
        'Tag:替换标签'
    );
});

test('formatDailyNoteBody preserves mid-body Tag lines, verbatim bodies, and blank external tags', () => {
    assert.equal(
        formatDailyNoteBody('说明 Tag: 示例\n真正结尾段落', '最终标签'),
        '说明 Tag: 示例\n真正结尾段落\n\nTag:最终标签'
    );
    assert.equal(
        formatDailyNoteBody('正文\nTag: 正文自带', '   '),
        '正文\nTag: 正文自带'
    );
    assert.equal(
        formatDailyNoteBody('正文\nTag: 正文自带', 'Tag:   '),
        '正文\nTag: 正文自带'
    );
    assert.equal(
        formatDailyNoteBody('  保留首尾空白  \n  ', '工程'),
        '  保留首尾空白  \n  \n\nTag:工程'
    );
    assert.equal(
        formatDailyNoteBody('', '仅外部标签', '[日记内容解析失败]'),
        '[日记内容解析失败]\n\nTag:仅外部标签'
    );
    assert.equal(
        formatDailyNoteBody('', '', '[日记内容解析失败]'),
        '[日记内容解析失败]'
    );
});

test('renderDailyNoteCard, hosted FC card, and text protocol template render a single Tag line', async t => {
    const dom = new JSDOM();
    t.after(() => dom.window.close());
    const { window } = dom;
    const { document } = window;
    window.marked = marked;

    const contentWithTag = '## 一句定型口诀\n\n- 要稳 -> 进程 + IPC。\n\nTag: 进程与线程, IPC';
    const html = renderDailyNoteCard(
        { command: 'create', maid: 'Nova', fileName: '底层成长', folder: '公共的日常', content: contentWithTag, tag: '进程与线程, IPC' },
        body => marked.parse(body)
    );
    const cardHost = document.createElement('div');
    cardHost.innerHTML = html;
    assert.equal((cardHost.querySelector('.diary-content').textContent.match(/Tag:/gi) || []).length, 1);

    const hosted = createHostedToolCallCard(document, [{
        id: 'diary-dup',
        type: 'function',
        function: {
            name: 'vcptools',
            arguments: JSON.stringify({
                tool_name: 'DailyNote',
                command: 'create',
                maid: 'Nova',
                folder: '公共的日常',
                fileName: '底层成长',
                Content: contentWithTag,
                Tag: '进程与线程, IPC',
            }),
        },
    }]);
    const hostedText = hosted.querySelector('.diary-content').textContent;
    assert.equal((hostedText.match(/Tag:/gi) || []).length, 1);
    assert.match(hostedText, /Tag:进程与线程, IPC/);

    const textProtocolTagBeforeContent = [
        '<<<[TOOL_REQUEST]>>>',
        'maid:「始」Nova「末」,',
        'tool_name:「始」DailyNote「末」,',
        'command:「始」create「末」,',
        'Tag:「始」进程与线程, IPC「末」,',
        `Content:「始ESCAPE」${contentWithTag}「末ESCAPE」`,
        '<<<[END_TOOL_REQUEST]>>>',
    ].join('\n');
    const compiled = await compileRenderJob({ text: textProtocolTagBeforeContent, role: 'assistant', markdown: { gfm: true } });
    const textHost = document.createElement('div');
    textHost.innerHTML = compiled.parts.join('');
    const textCardContent = textHost.querySelector('.diary-content')?.textContent || '';
    assert.equal((textCardContent.match(/Tag:/gi) || []).length, 1);
    assert.match(textCardContent, /Tag:进程与线程, IPC/);

    // Content 在前、独立 Tag 在后：外部 Tag 必须覆盖正文末尾旧 Tag，不再被正文内 Tag: 吞掉
    const textProtocolContentBeforeTagOverride = [
        '<<<[TOOL_REQUEST]>>>',
        'maid:「始」Nova「末」,',
        'tool_name:「始」DailyNote「末」,',
        'command:「始」create「末」,',
        'Content:「始ESCAPE」正文内容\n\nTag: 旧标签「末ESCAPE」,',
        'Tag:「始」新标签, 覆盖生效「末」',
        '<<<[END_TOOL_REQUEST]>>>',
    ].join('\n');
    const overrideCompiled = await compileRenderJob({ text: textProtocolContentBeforeTagOverride, role: 'assistant', markdown: { gfm: true } });
    const overrideHost = document.createElement('div');
    overrideHost.innerHTML = overrideCompiled.parts.join('');
    const overrideText = overrideHost.querySelector('.diary-content')?.textContent || '';
    assert.equal((overrideText.match(/Tag:/gi) || []).length, 1);
    assert.match(overrideText, /Tag:新标签, 覆盖生效/);
    assert.doesNotMatch(overrideText, /旧标签/);

    // Content 中间出现 Tag:/Date:/folder: 字面量，后面声明的真实元数据与 Tag 不应被误吞
    const textProtocolContentWithMidTag = [
        '<<<[TOOL_REQUEST]>>>',
        'maid:「始」Nova「末」,',
        'tool_name:「始」DailyNote「末」,',
        'command:「始」create「末」,',
        'Content:「始ESCAPE」说明 Tag: 示例写法\n说明 Date: 1999-01-01\n正文结尾段「末ESCAPE」,',
        'Date:「始」2026-12-28「末」,',
        'folder:「始」公共的日常「末」,',
        'Tag:「始」真实标签「末」',
        '<<<[END_TOOL_REQUEST]>>>',
    ].join('\n');
    const midTagCompiled = await compileRenderJob({ text: textProtocolContentWithMidTag, role: 'assistant', markdown: { gfm: true } });
    const midTagHost = document.createElement('div');
    midTagHost.innerHTML = midTagCompiled.parts.join('');
    assert.match(midTagHost.querySelector('.diary-content')?.textContent || '', /说明 Tag: 示例写法/);
    assert.match(midTagHost.querySelector('.diary-content')?.textContent || '', /Tag:真实标签/);
    assert.match(midTagHost.querySelector('.diary-date')?.textContent || '', /2026-12-28/);
    assert.match(midTagHost.querySelector('.diary-maid-info')?.textContent || '', /公共的日常/);
});

test('createCheckpointMessage deduplicates trailing Tag line in preserved diary markdown without mutating metadata', () => {
    const diaries = [{
        fileName: '底层成长.txt',
        folder: '公共的日常',
        agent: 'Nova',
        date: '2026-12-28',
        content: '成长正文\n\nTag: 进程与线程, IPC',
        tag: '进程与线程, IPC',
    }];
    const checkpoint = '<context_checkpoint>\n状态快照\n</context_checkpoint>';
    const message = createCheckpointMessage({ diaries, warnings: [], sourceCount: 1 }, checkpoint);
    assert.equal((message.content.match(/Tag:/gi) || []).length, 1);
    assert.match(message.content, /Tag:进程与线程, IPC/);
    assert.deepEqual(message.contextCompaction.diaries, diaries);
});
