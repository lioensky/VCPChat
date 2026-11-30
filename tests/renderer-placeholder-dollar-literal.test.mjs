import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/document-content-fixture.mjs';

// Placeholders are put back with String.prototype.replace. A string second
// argument expands $&, $', $` and $$, so code and formulas that contain them
// came back changed. These inputs must come back exactly as written.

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

test('shared document compiler preserves display math delimiters before mounting KaTeX', () => {
    const { root, surface, close } = fixture();
    try {
        surface.mount('质能方程：\n\n$$E = mc^2$$\n\n结束');
        assert.match(root.innerHTML, /<p>\$\$E = mc\^2\$\$<\/p>/);
    } finally { close(); }
});
