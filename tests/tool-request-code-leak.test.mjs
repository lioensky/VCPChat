import test from 'node:test';
import assert from 'node:assert/strict';
import { tokenizeVcpDocument } from '../modules/renderer/vcpDocumentScanner.js';
import { findExplicitStablePrefix } from '../modules/renderer/streamStableBoundary.js';

const request = content => `<<<[TOOL_REQUEST]>>>\ntool_name:「始」File「末」,\ncontent:「始」${content}「末」\n<<<[END_TOOL_REQUEST]>>>`;
const UNPAIRED = ['a\n```js\nb', '~~~\nx', 'it`s', '``` 单行', '```\na\n```\n```'];
const kinds = (text, mode) => tokenizeVcpDocument(text, { mode }).filter(region => region.kind !== 'markdown')
    .map(region => [region.kind, text.slice(region.start, region.end)]);

test('请求参数里未配对的围栏之后，正文代码块里的 <style> 仍是示例', () => {
    const fence = '```html\n<style>.a{}</style>\n```\n', style = '<style>.real{}</style>';
    for (const mode of ['stream', 'final']) for (const content of UNPAIRED) {
        const text = `${request(content)}\n${request(content)}\n${fence}例 \`<style>\` 完\n${style}`;
        assert.deepEqual(kinds(text, mode), [['tool-request', request(content)], ['tool-request', request(content)],
            ['code-fence', fence], ['inline-code', '`<style>`'], ['style', style]], `${mode} ${JSON.stringify(content)}`);
        // 结束符同一行后面的反引号串不是围栏。
        assert.deepEqual(kinds(`${request(content)} \`\`\`\n${style}`, 'final').at(-1), ['style', style]);
    }
});

test('没写完的请求和正文自己的围栏照旧保护到末尾', () => {
    assert.deepEqual(kinds(`${request('```')}\n${request('```').slice(0, 60)}\n<style>`, 'stream').at(-1)[0], 'tool-request');
    assert.deepEqual(kinds(`${request('```')}\n\`\`\`\n<style>`, 'stream').at(-1)[0], 'code-fence');
    // 注释里只是提到开始标记，不影响后面的代码块。
    assert.ok(!kinds(`<!-- <<<[TOOL_REQUEST]>>> -->\n\`\`\`\n<style>x</style>\n\`\`\`\n${request('x')}`, 'final').some(([kind]) => kind === 'style'));
});

test('请求参数里未配对的围栏不推迟后面段落固定下来', () => {
    for (const content of UNPAIRED) {
        const head = `${request(content)}\n`;
        const text = `${head}段一\n\n\`\`\`js\nx\n\`\`\`\n段二\n\n段三`;
        assert.equal(findExplicitStablePrefix(text), text.length - '段二\n\n段三'.length, JSON.stringify(content));
        // 后面正文自己的围栏没闭合时，切点与参数里没有围栏的情形相同。
        const open = '段一\n\n段二\n\n```js\nx\n\n', plain = `${request('x')}\n`;
        assert.equal(findExplicitStablePrefix(head + open) - head.length, findExplicitStablePrefix(plain + open) - plain.length);
    }
});
