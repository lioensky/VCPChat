import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { mountAttachmentSortable } from '../modules/renderer/attachmentSortable.js';

function setup(t) {
    const { window } = new JSDOM('<main></main>');
    const bar = window.document.querySelector('main');
    for (const name of ['甲', '乙', '丙']) {
        const card = window.document.createElement('div');
        card.className = 'card';
        card.dataset.clientEditUid = name;
        bar.append(card);
    }
    const replies = [];
    const handle = mountAttachmentSortable({
        container: bar, itemSelector: '.card',
        onReorder: () => new Promise(resolve => replies.push(resolve)),
    });
    t.after(() => { handle.destroy(); window.close(); });
    const cardThree = bar.children[2];
    return {
        replies,
        order: () => Array.from(bar.children, el => el.dataset.clientEditUid).join(''),
        moveLeft: () => cardThree.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true })),
        removeFirst: () => bar.children[0].remove(),
    };
}

for (const [first, second, expected] of [[false, true, '丙甲乙'], [false, false, '甲乙丙'], [true, false, '甲丙乙'], [true, true, '丙甲乙']]) {
    for (const replyOrder of [[0, 1], [1, 0]]) {
        test(`two quick moves, first ${first ? 'saved' : 'failed'}, second ${second ? 'saved' : 'failed'}, replies ${replyOrder}: shows the last saved order`, async t => {
            const f = setup(t);
            f.moveLeft();
            f.moveLeft();
            assert.equal(f.order(), '丙甲乙');
            for (const i of replyOrder) {
                f.replies[i]({ success: [first, second][i] });
                await new Promise(resolve => setImmediate(resolve));
            }
            assert.equal(f.order(), expected);
        });
    }
}

test('a move that fails after a card was removed keeps the remaining cards', async t => {
    const f = setup(t);
    f.moveLeft();
    f.removeFirst();
    f.replies[0]({ success: false });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.order(), '乙丙');
});
