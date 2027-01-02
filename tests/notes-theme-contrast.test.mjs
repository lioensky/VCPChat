import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('Notemodules/notes.css uses readable primary-text on active items and dailynote-folder contrast', () => {
    const css = fs.readFileSync(path.resolve('Notemodules/notes.css'), 'utf8');
    const activeRule = css.match(/\.note-list-panel\s+\.folder-header-row\.active\s*\{[^}]*\}/);
    const dailyNoteRule = css.match(/\.note-list-panel\s+\.dailynote-folder\s*\{[^}]*\}/);
    assert.ok(activeRule, 'folder-header-row.active rule exists');
    assert.ok(dailyNoteRule, 'dailynote-folder rule exists');

    assert.doesNotMatch(activeRule[0], /--text-on-accent/);
    assert.match(activeRule[0], /color:\s*var\(--primary-text\)/);
    assert.doesNotMatch(dailyNoteRule[0], /--text-on-accent/);
    assert.match(dailyNoteRule[0], /color:\s*var\(--primary-text\)/);
});
