import test from 'node:test';
import assert from 'node:assert/strict';
import { findToolReturnBoundary } from '../modules/renderer/toolReturnBoundary.js';
import { appendAssistantSegmentText, expandHostedHistoryMessage, splitLeadingReceipt } from '../modules/chat/hostedToolHistory.js';
import { createStreamSession } from '../modules/chat/streamSession.js';

const request = content => `<<<[TOOL_REQUEST]>>>\ntool_name:「始」File「末」,\ncontent:「始」${content}「末」\n<<<[END_TOOL_REQUEST]>>>\n`;
const batch = (id, body = '完成') => `<<<[VCP_TOOL_BATCH_START:${id}]>>>\n${body}\n<<<[VCP_TOOL_BATCH_END:${id}]>>>`;
const wrapped = id => `\n<<<[ROLE_DIVIDE_USER]>>>\n${batch(id)}\n<<<[END_ROLE_DIVIDE_USER]>>>`;
const legacyResult = '[[VCP调用结果信息汇总:\nok\nVCP调用结果结束]]';
const call = { id: 'a', type: 'function', function: { name: 'vcptools', arguments: '{"tool_name":"A"}' } };

test('请求参数里未配对的围栏或反引号不影响之后回执的识别', () => {
    for (const content of ['x\n```js\ncode', '~~~\ncode', 'it`s', '``` 单行', '```\na\n```\n```', '含 `x` 与 ``']) {
        for (const receipt of [batch('1'), legacyResult]) {
            const text = `说明\n${request(content)}${receipt}`;
            assert.equal(findToolReturnBoundary(`${text}\n`), text.length, JSON.stringify(content));
            // 第二次调用同样要被识别：写到一半、已写完未返回时都不是安全点。
            assert.equal(findToolReturnBoundary(`${text}\n${request('ok').slice(0, 60)}`), 0);
            assert.equal(findToolReturnBoundary(`${text}\n${request('```')}`), 0);
            const next = `${text}\n${request('```')}${batch('2')}`;
            assert.equal(findToolReturnBoundary(next), next.length);
        }
    }
});

test('请求之前的反引号不能越过请求与参数或回执里的反引号配对', () => {
    const text = `先看 \` 这个\n${request('a ` b')}${batch('1')}`;
    assert.equal(findToolReturnBoundary(text), text.length);
    assert.equal(findToolReturnBoundary(`${text}\n再看 \` 一眼`), text.length);
});

test('后面各行才到的反引号不能回头改变已写完的请求', () => {
    const quoted = `\`\` 开头 \`${request('x').replaceAll('\n', ' ')}\`\n${request('y')}${batch('1')}`;
    for (const tail of ['', '\n', '\n``', '\n`', '\n```']) assert.equal(findToolReturnBoundary(quoted + tail), quoted.length, JSON.stringify(tail));
});

test('围栏里的请求示例不会因为更早的单个反引号而被当成真请求', () => {
    const text = `${batch('0')}\n`;
    const example = `${text}孤立 \` 反引号\n\`\`\`js\n${request('x')}`;
    for (const tail of ['', '`', '``', '```', '```js']) assert.equal(findToolReturnBoundary(example + tail), text.length - 1, JSON.stringify(tail));
});

test('正文里真正的代码块仍按代码处理', () => {
    const real = `${batch('0')}\n`;
    const end = real.length - 1;
    for (const code of [`\`\`\`\n${batch('1')}`, `\`\`\`\n${request('x')}${batch('1')}`, `\`\`\`\n${batch('1')}\n\`\`\`\n`, `例 \`${request('x').replaceAll('\n', ' ')}\` 完`, `~~~\n${batch('1')}`]) {
        assert.equal(findToolReturnBoundary(real + code), end, code);
        assert.equal(findToolReturnBoundary(code), 0, code);
    }
    // 请求之后正文自己开的围栏也一样。
    const after = `${request('```')}${batch('1')}`;
    assert.equal(findToolReturnBoundary(`${after}\n\`\`\`\n${batch('2')}`), after.length);
});

const segmentsOf = (text, cuts) => {
    let segments = [{ content: '前文' }, { tool_calls: [call] }];
    for (let index = 0; index < cuts.length - 1; index++) segments = appendAssistantSegmentText(segments, text.slice(cuts[index], cuts[index + 1]));
    return JSON.parse(JSON.stringify(segments.slice(2)));
};

test('回执分段与网络切片无关', () => {
    const cases = {
        [`${wrapped('1')}\n正文`]: [{ content: wrapped('1'), receipt: true }, { content: '\n正文' }],
        [`${wrapped('1')}正文`]: [{ content: wrapped('1'), receipt: true }, { content: '正文' }],
        [`${wrapped('1')}  \r\n`]: [{ content: wrapped('1'), receipt: true }, { content: '  \r\n' }],
        [`\n${batch('1')}\n正文`]: [{ content: `\n${batch('1')}`, receipt: true }, { content: '\n正文' }],
        [`${batch('1')}${batch('2')}`]: [{ content: batch('1'), receipt: true }, { content: batch('2') }],
        [`不是回执 ${batch('1')}`]: [{ content: `不是回执 ${batch('1')}` }],
        [`<<<[ROLE_DIVIDE_USER]>>>${batch('1')}夹字<<<[END_ROLE_DIVIDE_USER]>>>`]: [{ content: `<<<[ROLE_DIVIDE_USER]>>>${batch('1')}夹字<<<[END_ROLE_DIVIDE_USER]>>>` }],
        [`<<<[VCP_TOOL_BATCH_START:]>>>${batch('1')}`]: [{ content: `<<<[VCP_TOOL_BATCH_START:]>>>${batch('1')}` }],
        [wrapped('1').slice(0, -5)]: [{ content: wrapped('1').slice(0, -5) }],
    };
    for (const [text, expected] of Object.entries(cases)) {
        assert.deepEqual(segmentsOf(text, [0, text.length]), expected, `整片 ${text}`);
        assert.deepEqual(segmentsOf(text, Array.from({ length: text.length + 1 }, (_, index) => index)), expected, `逐字 ${text}`);
        for (let at = 1; at < text.length; at++) assert.deepEqual(segmentsOf(text, [0, at, text.length]), expected, `切在 ${at} ${text}`);
    }
});

test('同一份分段可以接不同的后文，互不影响', () => {
    const start = appendAssistantSegmentText([{ tool_calls: [call] }], batch('1').slice(0, 40));
    const closed = appendAssistantSegmentText(start, batch('1').slice(40));
    const other = appendAssistantSegmentText(start, '另一条');
    assert.equal(closed.at(-1).receipt, true);
    assert.deepEqual(other.at(-1), { content: `${batch('1').slice(0, 40)}另一条` });
    // 从历史恢复的分段没有推进状态，也能接着收。
    assert.deepEqual(appendAssistantSegmentText(JSON.parse(JSON.stringify(start)), batch('1').slice(40)), closed);
});

test('旧历史的两种分段与新分段回放成相同的对话', () => {
    const text = `${wrapped('1')}\n正文`;
    const history = segments => expandHostedHistoryMessage({ role: 'assistant', content: text, assistantSegments: [{ tool_calls: [call] }, ...segments] });
    const expected = [{ role: 'user', content: batch('1') }, { role: 'assistant', content: '正文' }];
    assert.deepEqual(history([{ content: wrapped('1'), receipt: true }, { content: '\n正文' }]), expected);
    assert.deepEqual(history([{ content: `${wrapped('1')}\n`, receipt: true }, { content: '正文' }]), expected);
    assert.deepEqual(history([{ content: text }]), expected);
    assert.equal(splitLeadingReceipt(text).rest, '\n正文');
});

test('大回执闭合前，会话每片只看新到的内容', () => {
    const cost = lines => {
        const session = createStreamSession({ sessionId: 's', conversationKey: 'k' });
        session.pushChunk({ vcpHostedToolCalls: [call] });
        const chunks = batch('1', '{"k":"值"}\n'.repeat(lines)).match(/[\s\S]{1,12}/g);
        const begin = process.cpuUsage().user;
        for (const chunk of chunks) session.pushChunk(chunk);
        const used = process.cpuUsage(undefined).user - begin;
        assert.equal(session.snapshot.assistantSegments.at(-1).receipt, true);
        return used / chunks.length;
    };
    cost(2000);
    // 全文重扫时 50 万字约为每片 400 µs 以上；按片推进只有几微秒，留足余量避免受机器负载影响。
    assert.ok(cost(50_000) < 60);
});
