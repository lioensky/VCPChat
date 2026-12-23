import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = file => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('hover-only actions are not pinned open by focus left over from a mouse click', () => {
    const targets = {
        'styles/chat.css': ['message-attachment-eye-btn', 'message-attachment-drag-handle', 'file-preview-remove-btn'],
        'styles/messageRenderer.css': ['vcp-code-copy-button'],
        'styles/ui-system/tool-presentation.css': ['vcp-tool-result-delete-btn', 'vcp-tool-row-state'],
        'styles/ui-system/notification-center-cards.css': ['notification-card-actions'],
    };
    for (const [file, names] of Object.entries(targets)) {
        const selectors = [...read(file).matchAll(/([^{}]+)\{[^{}]*\}/g)].flatMap(match => match[1].split(',\n'));
        for (const name of names) {
            const own = selectors.filter(selector => selector.includes(`.${name}`));
            assert.ok(own.some(selector => selector.includes(':focus-visible)')), `${name} 键盘移到时要显示`);
            assert.ok(own.every(selector => !selector.includes(':focus-within')), `${name} 不能跟随 :focus-within`);
        }
    }
    const trajectory = read('styles/ui-system/side-pane-model-trajectory.css');
    assert.match(trajectory, /:is\(:hover, :focus-visible, :has\(:focus-visible\)\) \.side-traj-row-copy[^{]*\{ opacity: 1; \}/);
    // 从行头按 Tab 过来时按钮必须已可聚焦
    assert.match(trajectory, /:is\(:hover, :focus-within\) \.side-traj-row-copy[^{]*\{ display: inline-flex; \}/);
});
