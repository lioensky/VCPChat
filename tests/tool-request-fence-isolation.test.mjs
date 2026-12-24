import test from 'node:test';
import assert from 'node:assert/strict';
import { findInterruptedRequestStarts, findUnclosedToolRequest, readToolRequestField, replaceToolRequestBlocks } from '../modules/renderer/toolRequestScanner.js';
import { createVcpSourceIndex } from '../modules/renderer/vcpDocumentScanner.js';
import { removeToolCard } from '../modules/renderer/toolCardHistoryEdit.js';
import { extractDiaryText } from '../modules/chat/contextCompactionState.js';

const request = (name, content) => `<<<[TOOL_REQUEST]>>>\ntool_name:「始」${name}「末」,\nContent:「始」${content}「末」\n<<<[END_TOOL_REQUEST]>>>\n`;
const UNPAIRED = ['a\n```js\nb', '~~~\nx', 'it`s', '``` 单行', '```\na\n```\n```'];
const names = (text, options) => {
    const found = [];
    replaceToolRequestBlocks(text, (_raw, body) => { found.push(readToolRequestField(body, 'tool_name')); return 'CARD'; }, options);
    return found;
};

test('前一个请求参数里未配对的围栏或反引号不会让后面的请求变成代码', () => {
    for (const content of UNPAIRED) {
        const text = `${request('A', content)}中间\n${request('B', content)}${request('C', '`')}`;
        assert.deepEqual(names(text), ['A', 'B', 'C'], JSON.stringify(content));
        assert.deepEqual(names(text, { sourceIndex: createVcpSourceIndex(text) }), ['A', 'B', 'C']);
        const open = request('D', 'x').slice(0, 50);
        assert.equal(findUnclosedToolRequest(text + open)?.startIndex, text.length);
        assert.equal(findUnclosedToolRequest(text), null);
    }
});

test('正文自己的围栏和行内代码里的请求仍是示例', () => {
    const first = request('A', '```');
    for (const code of [`\`\`\`\n${request('B', 'x')}\`\`\`\n`, `例 \`${request('B', 'x').replaceAll('\n', ' ')}\` 完\n`]) {
        assert.deepEqual(names(`${first}${code}${request('C', 'x')}`), ['A', 'C']);
    }
    assert.deepEqual(names(`${first}\`\`\`\n${request('B', 'x')}`), ['A']);
    assert.equal(findUnclosedToolRequest(`${first}\`\`\`\n${request('B', 'x').slice(0, 50)}`), null);
});

test('替换后剩下的半截请求照常封存', () => {
    const rest = replaceToolRequestBlocks(`${request('A', '```')}${request('B', 'x').slice(0, 50)}`, () => 'CARD');
    assert.deepEqual(findInterruptedRequestStarts(rest), [rest.indexOf('<<<[TOOL_REQUEST]>>>')]);
});

test('压缩时参数含未配对围栏的请求之后，日记仍被提取', () => {
    const legacy = '<<<DailyNoteStart>>>\nMaid: 测试\nDate: 2026-01-02\nContent: 旧式日记\n<<<DailyNoteEnd>>>';
    for (const content of UNPAIRED) {
        const diaries = [], warnings = [];
        const rest = extractDiaryText(`${request('File', content)}${request('DailyNote', '新式日记').replace('Content:', 'maid:「始」测试「末」,\nDate:「始」2026-01-02「末」,\nContent:')}${legacy}\n收尾`, diaries, warnings);
        assert.ok(!rest.includes('新式日记') && !rest.includes('旧式日记'), JSON.stringify(content));
        assert.ok(rest.includes('收尾') && rest.includes(content));
        assert.deepEqual(diaries.map(diary => diary.content.trim()), ['新式日记', '旧式日记']);
        assert.deepEqual(warnings, []);
        assert.equal(removeToolCard({ role: 'assistant', content: `${request('File', content)}${legacy}` },
            { kind: 'legacy-note', key: legacy }, raw => raw)?.content, request('File', content));
    }
});
