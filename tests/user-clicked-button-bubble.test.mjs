import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);

function stripComments(css) {
    return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function splitTopLevelCommas(selectorList) {
    const parts = [];
    let depth = 0;
    let current = '';
    for (const ch of selectorList) {
        if (ch === '(' || ch === '[') depth++;
        else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
        if (ch === ',' && depth === 0) {
            if (current.trim()) parts.push(current.trim());
            current = '';
        } else {
            current += ch;
        }
    }
    if (current.trim()) parts.push(current.trim());
    return parts;
}

function addSpecificity(a, b) {
    return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function compareSpecificity(a, b) {
    for (let i = 0; i < 3; i++) {
        if (a[i] !== b[i]) return a[i] - b[i];
    }
    return 0;
}

function maxSpecificity(list) {
    return list.reduce((best, item) => (compareSpecificity(item, best) > 0 ? item : best), [0, 0, 0]);
}

function calcSpecificity(selector) {
    let spec = [0, 0, 0];
    let rest = '';
    for (let i = 0; i < selector.length; i++) {
        if (selector[i] === ':' && /^(?:is|not|has|where)\(/i.test(selector.slice(i + 1))) {
            const nameMatch = selector.slice(i + 1).match(/^(is|not|has|where)\(/i);
            const fnName = nameMatch[1].toLowerCase();
            const start = i + 1 + nameMatch[0].length;
            let depth = 1;
            let end = start;
            while (end < selector.length && depth > 0) {
                if (selector[end] === '(') depth++;
                else if (selector[end] === ')') depth--;
                end++;
            }
            const inner = selector.slice(start, end - 1);
            if (fnName !== 'where') {
                spec = addSpecificity(spec, maxSpecificity(splitTopLevelCommas(inner).map(calcSpecificity)));
            }
            i = end - 1;
            rest += ' ';
        } else {
            rest += selector[i];
        }
    }

    const pseudoElements = (rest.match(/::[a-z-]+/gi) || []).length;
    const withoutPseudoElements = rest.replace(/::[a-z-]+/gi, ' ').replace(/>|\+|~/g, ' ');
    const ids = (withoutPseudoElements.match(/#[a-z0-9_-]+/gi) || []).length;
    const classes = (withoutPseudoElements.match(/\.[a-z0-9_-]+|\[[^\]]+\]|:[a-z-]+/gi) || []).length;
    const elements = withoutPseudoElements
        .replace(/#[a-z0-9_-]+/gi, ' ')
        .replace(/\.[a-z0-9_-]+|\[[^\]]+\]|:[a-z-]+/gi, ' ')
        .split(/\s+/)
        .filter(token => token && token !== '*')
        .length;

    return addSpecificity(spec, [ids, classes, elements + pseudoElements]);
}

function findRules(css, predicate) {
    const clean = stripComments(css);
    const rules = [];
    const ruleRegex = /([^{}]+)\{([^}]*)\}/g;
    let match;
    while ((match = ruleRegex.exec(clean)) !== null) {
        const selectors = splitTopLevelCommas(match[1]);
        if (predicate(selectors, match[2])) {
            rules.push({ selectors, body: match[2] });
        }
    }
    return rules;
}

test('styles/messageRenderer.css keeps .user-clicked-button-bubble as inline-block above chat.css p > span', () => {
    const messageRendererCss = readFileSync(new URL('styles/messageRenderer.css', root), 'utf8');
    const chatCss = readFileSync(new URL('styles/chat.css', root), 'utf8');

    const bubbleRules = findRules(messageRendererCss, selectors =>
        selectors.some(s => /\.message-item\s+\.md-content\s+\.user-clicked-button-bubble\b/.test(s))
    );
    assert.equal(bubbleRules.length, 1, 'expected exactly one scoped .user-clicked-button-bubble rule');
    const { selectors, body } = bubbleRules[0];

    assert.ok(selectors.includes('.user-clicked-button-bubble'), 'standalone selector should remain intact');
    const scopedSelector = selectors.find(s => /\.message-item\s+\.md-content\s+\.user-clicked-button-bubble\b/.test(s));

    const chatSpanRules = findRules(chatCss, (chatSelectors, chatBody) =>
        chatSelectors.some(s => /\.message-item\s+\.md-content\s+p\s*>\s*span\b/.test(s))
        && /display\s*:\s*inline\s*;/.test(chatBody)
    );
    assert.ok(chatSpanRules.length >= 1, 'expected .message-item .md-content p > span { display: inline; } in styles/chat.css');
    const chatSpanSelectors = chatSpanRules.flatMap(r => r.selectors).filter(s => /p\s*>\s*span\b/.test(s));
    const strongestChatSpan = maxSpecificity(chatSpanSelectors.map(calcSpecificity));
    const bubbleSpecificity = calcSpecificity(scopedSelector);

    assert.ok(
        compareSpecificity(bubbleSpecificity, strongestChatSpan) > 0,
        `expected ${scopedSelector} ${JSON.stringify(bubbleSpecificity)} to beat chat.css p > span ${JSON.stringify(strongestChatSpan)}`
    );

    assert.match(body, /display\s*:\s*inline-block\s*;/);
    assert.match(body, /box-sizing\s*:\s*border-box\s*;/);
    assert.match(body, /max-width\s*:\s*calc\(100%\s*-\s*8px\)\s*;/);
    assert.match(body, /overflow-wrap\s*:\s*anywhere\s*;/);
});

test('calcSpecificity handles functional pseudo-classes accurately', () => {
    assert.deepEqual(calcSpecificity(':where(#a .b p)'), [0, 0, 0]);
    assert.deepEqual(calcSpecificity(':not(#a, .b)'), [1, 0, 0]);
    assert.deepEqual(calcSpecificity(':is(.a, .b.c)::before'), [0, 2, 1]);
});
