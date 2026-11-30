import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fixture } from './helpers/document-content-fixture.mjs';

// Placeholders are put back with String.prototype.replace. A string second
// argument expands $&, $', $` and $$, so code and formulas that contain them
// came back changed. These inputs must come back exactly as written.
const require = createRequire(import.meta.url);
const { marked } = require('marked');
const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
const between = (source, start, end) => {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from);
    assert.ok(from !== -1 && to !== -1, `missing ${start}`);
    return source.slice(from, to);
};

const shellCode = "```bash\nIFS=$'\\n'\nprintf '%s' \"$$\"\n```";
const jsCode = "```js\nconst escaped = s.replace(/[.*+?]/g, '\\\\$&');\n```";

test('shared document compiler keeps dollar sequences in fenced code', () => {
    const { root, surface, close } = fixture();
    try {
        const body = '<script>const price = \'$$5\'; const tail = "$\'";</script>';
        surface.mount(`前文\n\n${shellCode}\n\n${jsCode}\n\n\`\`\`html\n${body}\n\`\`\`\n\n后文`);
        const codes = [...root.querySelectorAll('pre code')].map(node => node.textContent);
        assert.deepEqual(codes, [shellCode.split('\n').slice(1, -1).join('\n') + '\n',
            jsCode.split('\n').slice(1, -1).join('\n') + '\n', body + '\n']);
        assert.equal(root.querySelector('script'), null);
    } finally { close(); }
});

const loadForum = () => {
    const forum = read('../Forummodules/forum.js');
    const functions = between(forum, 'function scopeSelector(', '// ===== End ported functions =====')
        + between(forum, 'function escapeHtml(', '// ========== Custom Dialog Functions ==========');
    return new Function(
        'window', 'marked',
        functions + '\nreturn { renderMarkdownWithProtectedMath, enhanceMarkdown };'
    )({ marked }, marked);
};

test('forum keeps $$ display math', () => {
    const { renderMarkdownWithProtectedMath } = loadForum();
    const html = renderMarkdownWithProtectedMath('质能方程：\n\n$$E = mc^2$$\n\n结束');
    assert.match(html, /<p>\$\$E = mc\^2\$\$<\/p>/);
});

test('forum keeps $ patterns inside code blocks', () => {
    const { enhanceMarkdown } = loadForum();
    const markdown = `说明\n\n${shellCode}\n\n${jsCode}\n`;
    assert.equal(enhanceMarkdown(markdown), markdown);
});
