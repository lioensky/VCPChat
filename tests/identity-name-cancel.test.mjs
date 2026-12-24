import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { buildUserProfileCard } from '../modules/settings/render/widgets.js';

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
function between(source, first, last) {
    const start = source.indexOf(first);
    const end = source.indexOf(last, start);
    assert.ok(start >= 0 && end > start, first);
    return source.slice(start, end);
}

// 真实的资料卡片、改名逻辑、Esc 分派器和设置窗的 Esc 登记，只替换关闭窗口这一步
function setup(t) {
    const { window: win } = new JSDOM('<div id="globalSettingsModal" class="modal active"><form id="globalSettingsForm"></form></div>',
        { runScripts: 'outside-only', pretendToBeVisual: true });
    t.after(() => win.close());
    const doc = win.document;
    const form = doc.getElementById('globalSettingsForm');
    form.append(buildUserProfileCard(doc));
    const input = doc.getElementById('userName');
    input.value = '原来的名字';
    win.closed = 0;
    win.uiHelperFunctions = { closeModal() { win.closed += 1; } };
    const shell = read('modules/ui-system/next-shell/next-shell-controller.js');
    const bridge = read('modules/ui-system/settings-bridge.js');
    const start = bridge.indexOf('function bindIdentityNameEditor(');
    win.eval([
        read('modules/ui-system/next-shell/escape-dispatcher.js'),
        'const { EscapeDispatcher } = VCPNextShell; const mountScope = null; let escapeDispatcher, settingsEscapeDisposer;',
        between(shell, 'escapeDispatcher = new EscapeDispatcher(', 'if (mountScope) mountScope.own(settingsEscapeDisposer'),
        'const ensurePresentationScope = () => null;',
        bridge.slice(start, bridge.indexOf('\n}\n', start) + 3),
        'bindIdentityNameEditor(document.getElementById("globalSettingsForm"));',
    ].join('\n'));
    const saved = [];
    form.addEventListener('input', () => saved.push(input.value));
    doc.querySelector('.vcp-uiux-identity-name-edit').click();
    input.value = '改到一半';
    input.dispatchEvent(new win.Event('input', { bubbles: true }));
    const press = (key, init = {}) => doc.activeElement.dispatchEvent(
        new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
    return { win, doc, input, saved, press, shown: () => doc.querySelector('.vcp-uiux-identity-name-value').textContent };
}

test('Escape while renaming restores the name and leaves settings open', t => {
    const f = setup(t);
    f.press('Escape');
    assert.equal(f.win.closed, 0);
    assert.equal(f.input.value, '原来的名字');
    assert.equal(f.shown(), '原来的名字');
    assert.equal(f.saved.at(-1), '原来的名字', 'autosave must see the restored name');
    assert.equal(f.input.hidden, true);
    f.doc.body.focus();
    f.press('Escape');
    assert.equal(f.win.closed, 1, 'the next Escape closes settings as before');
});

test('the cancel button tells autosave about the restored name', t => {
    const f = setup(t);
    f.doc.querySelector('.vcp-uiux-identity-name-cancel').click();
    assert.equal(f.input.value, '原来的名字');
    assert.equal(f.saved.at(-1), '原来的名字');
});

test('IME keys do not end renaming, and Enter keeps the new name', t => {
    const f = setup(t);
    f.press('Escape', { isComposing: true });
    f.press('Enter', { isComposing: true });
    assert.equal(f.win.closed, 0);
    assert.equal(f.input.hidden, false);
    f.press('Enter');
    assert.equal(f.input.hidden, true);
    assert.equal(f.input.value, '改到一半');
});
