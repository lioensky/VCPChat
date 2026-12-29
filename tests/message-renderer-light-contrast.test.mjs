import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('styles/messageRenderer.css provides light-theme contrast for links and inline code', () => {
    const css = fs.readFileSync(path.resolve('styles/messageRenderer.css'), 'utf8');

    // 正文链接的颜色不得覆盖附件卡片；同时禁止旧版强制浅蓝色规则回归。
    assert.doesNotMatch(css, /\.md-content\s+a(?:\:not\(\.message-attachment-file\))?\s*\{[^}]*#87CEEB\s*!important/i);
    assert.match(css, /\.md-content\s+a:not\(\.message-attachment-file\)\s*\{[^}]*var\(--link-color,\s*#87CEEB\)/i);
    assert.match(
        css,
        /body\[data-vcp-theme="light"\]\s+\.md-content\s+a:not\(\.message-attachment-file\),\s*body\.light-theme\s+\.md-content\s+a:not\(\.message-attachment-file\)\s*\{[^}]*var\(--link-color,\s*#1B5E91\)/i
    );
    assert.match(
        css,
        /body\[data-vcp-theme="light"\]\s+\.message-item\s+\.md-content\s+:not\(pre\)\s*>\s*code,\s*body\.light-theme\s+\.message-item\s+\.md-content\s+:not\(pre\)\s*>\s*code\s*\{[^}]*background-color:\s*color-mix\(/i
    );
});
