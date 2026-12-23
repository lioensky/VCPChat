import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = file => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('@ tag highlights take no layout space of their own', () => {
    const css = read('styles/messageRenderer.css');
    for (const name of ['highlighted-tag', 'highlighted-alert-tag']) {
        const rule = css.match(new RegExp(`\\n\\.md-content \\.${name} \\{([^}]*)\\}`))[1];
        assert.match(rule, /font-weight: inherit;/);
        assert.doesNotMatch(rule, /inline-block|line-height|border:/);
        const inline = prop => parseFloat(rule.match(new RegExp(`${prop}: \\S+ (-?\\d+)px;`))[1]);
        assert.equal(inline('margin') + inline('padding'), 0);
    }
});
