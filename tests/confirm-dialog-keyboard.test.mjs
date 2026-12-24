import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const helpers = readFileSync(new URL('../modules/ui-helpers.js', import.meta.url), 'utf8');

function setup(t) {
    const { window: win } = new JSDOM('<button id="opener">删除</button><input id="outside">', { runScripts: 'outside-only' });
    t.after(() => win.close());
    win.eval(helpers);
    const doc = win.document;
    const open = () => {
        const state = { answer: undefined };
        win.uiHelperFunctions.showConfirmDialog('确认删除？', '删除', '删除', '取消', true)
            .then(value => { state.answer = value; });
        return state;
    };
    const key = async (value, init = {}) => {
        const event = new win.KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...init });
        doc.activeElement.dispatchEvent(event);
        await Promise.resolve();
        return event;
    };
    return { doc, open, key };
}

test('Enter on the focused cancel button cancels instead of confirming', async t => {
    const { doc, open, key } = setup(t);
    const dialog = open();
    await key('Tab');
    assert.ok(doc.activeElement.matches('.confirm-dialog-cancel'));
    assert.equal((await key('Enter')).defaultPrevented, true);
    assert.equal(dialog.answer, false);
});

test('Enter still confirms from the default button, but a held key or IME selection does not', async t => {
    const { open, key } = setup(t);
    const dialog = open();
    await key('Enter', { repeat: true });
    await key('Enter', { isComposing: true });
    await key('Enter', { keyCode: 229 });
    assert.equal(dialog.answer, undefined);
    await key('Enter');
    assert.equal(dialog.answer, true);
});

test('Enter does not confirm when focus is outside the dialog', async t => {
    const { doc, open, key } = setup(t);
    const dialog = open();
    doc.getElementById('outside').focus();
    await key('Enter');
    assert.equal(dialog.answer, undefined);
    await key('Escape');
    assert.equal(dialog.answer, false);
});

test('stacked dialogs answer only the one that holds focus', async t => {
    const { open, key } = setup(t);
    const lower = open();
    const upper = open();
    await key('Enter');
    assert.equal(upper.answer, true);
    assert.equal(lower.answer, undefined);
});
