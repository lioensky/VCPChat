import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

function calcSpecificity(selector) {
    const cleaned = selector
        .replace(/::[a-z-]+/gi, '')
        .replace(/>|\+|~/g, ' ');
    const ids = (cleaned.match(/#[a-z0-9_-]+/gi) || []).length;
    const classes = (cleaned.match(/\.[a-z0-9_-]+|\[[^\]]+\]|:[a-z-]+(?:\([^)]*\))?/gi) || []).length;
    const stripped = cleaned
        .replace(/#[a-z0-9_-]+/gi, ' ')
        .replace(/\.[a-z0-9_-]+|\[[^\]]+\]|:[a-z-]+(?:\([^)]*\))?/gi, ' ');
    const elements = stripped.split(/\s+/).filter(Boolean).length;
    return [ids, classes, elements];
}

function compareSpecificity(a, b) {
    for (let i = 0; i < 3; i++) {
        if (a[i] !== b[i]) return a[i] - b[i];
    }
    return 0;
}

test('styles/messageRenderer.css keeps .user-clicked-button-bubble as inline-block above chat.css p > span', () => {
    const css = fs.readFileSync(path.resolve('styles/messageRenderer.css'), 'utf8');
    const ruleMatch = css.match(/([^{}]*\.message-item\s+\.md-content\s+\.user-clicked-button-bubble[^{}]*)\{([^}]*)\}/);
    assert.ok(ruleMatch, 'expected a high-specificity rule for .message-item .md-content .user-clicked-button-bubble');

    const selectors = ruleMatch[1]
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
    const body = ruleMatch[2];

    assert.ok(selectors.includes('.user-clicked-button-bubble'), 'standalone selector should remain intact');
    const scopedSelector = selectors.find(s => s.includes('.message-item .md-content .user-clicked-button-bubble'));
    assert.ok(scopedSelector, 'expected scoped selector under .message-item .md-content');

    const chatSpanSpecificity = calcSpecificity('.message-item .md-content p > span');
    const bubbleSpecificity = calcSpecificity(scopedSelector);
    assert.ok(
        compareSpecificity(bubbleSpecificity, chatSpanSpecificity) > 0,
        `expected ${scopedSelector} ${JSON.stringify(bubbleSpecificity)} to beat .message-item .md-content p > span ${JSON.stringify(chatSpanSpecificity)}`
    );

    assert.match(body, /display\s*:\s*inline-block\s*;/);
    assert.match(body, /box-sizing\s*:\s*border-box\s*;/);
    assert.match(body, /max-width\s*:\s*calc\(100%\s*-\s*8px\)\s*;/);
    assert.match(body, /overflow-wrap\s*:\s*anywhere\s*;/);
});
