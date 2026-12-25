import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, tick } from './helpers/side-chat-surface-fixture.mjs';

// 在夹具之前登记，断言失败时先放行挂起的写盘，再卸载侧聊
function deferred(t) {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    t.after(() => resolve(null));
    return { promise, resolve };
}

async function failedAnswer(t, { showConfirmDialog, onSave = () => ({ error: 'offline' }) } = {}) {
    const f = await fixture(t, {
        showConfirmDialog,
        onSave: list => list.some(message => message.role === 'assistant') ? onSave(list) : null,
    });
    f.submit('first question');
    await f.untilIdle();
    const badge = f.doc.querySelector('.side-chat-persistence-badge');
    assert.equal(badge.hidden, false);
    const rightClick = () => badge.dispatchEvent(
        new f.dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    return { ...f, badge, rightClick };
}

test('right-clicking the unsaved badge discards only after confirmation', async t => {
    const answers = [];
    const f = await failedAnswer(t, { showConfirmDialog: () => new Promise(resolve => answers.push(resolve)) });
    f.rightClick();
    f.rightClick();
    await tick();
    assert.equal(answers.length, 1);
    assert.equal(f.handle.getUnsavedStatus().hasUnsavedChanges, true);
    answers[0](false);
    await tick();
    assert.equal(f.handle.getUnsavedStatus().hasUnsavedChanges, true);
    assert.equal((await f.handle.requestClose()).reason, 'UNSAVED_CHANGES');
    f.rightClick();
    answers[1](true);
    await tick();
    assert.equal(f.handle.getUnsavedStatus().hasUnsavedChanges, false);
    assert.equal(f.badge.hidden, true);
});

test('a late discard confirmation does not clear the failure of a newer answer', async t => {
    const decision = deferred(t);
    const f = await failedAnswer(t, { showConfirmDialog: () => decision.promise });
    f.rightClick();
    f.submit('second question');
    await f.untilIdle();
    decision.resolve(true);
    await tick();
    assert.equal(f.handle.getUnsavedStatus().hasUnsavedChanges, true);
});

test('repeated clicks share one retry write', async t => {
    const retry = deferred(t);
    let writes = 0;
    const f = await failedAnswer(t, { onSave: () => ++writes === 1 ? { error: 'offline' } : retry.promise });
    f.badge.click();
    f.badge.click();
    await tick();
    assert.equal(writes, 2);
    retry.resolve(null);
    await tick();
    assert.equal(f.badge.hidden, true);
});

test('a retry that finishes late keeps the newer answer and its save failure', async t => {
    const retry = deferred(t);
    let writes = 0;
    const f = await failedAnswer(t, { onSave: list => {
        if (list.some(message => message.content === 'second question')) return { error: 'newer failure' };
        return ++writes === 1 ? { error: 'offline' } : retry.promise;
    } });
    f.badge.click();
    f.submit('second question');
    await f.untilIdle();
    assert.equal(f.handle.getUnsavedStatus().error, 'newer failure');
    retry.resolve(null);
    await tick();
    assert.equal(f.handle.getUnsavedStatus().error, 'newer failure');
    assert.ok(f.getConversation().historyRef.get().some(message => message.content === 'second question'));
});
