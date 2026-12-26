import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createMainChatPreview } from '../modules/renderer/mainChatPreview.js';

const message = { id: 'u', role: 'user', content: '提问' };
const turn = { id: 'reply', entryId: 'entry', questionId: 'u', questionAgeMs: 100 };
const stop = { reply: 'reply', retractWithinMs: 3000 };

function fixture(t, result = { success: true }) {
    const dom = new JSDOM('<main></main><textarea></textarea>');
    t.after(() => dom.window.close());
    const doc = dom.window.document;
    const root = doc.querySelector('main');
    const input = doc.querySelector('textarea');
    const render = model => {
        const node = root.appendChild(doc.createElement('div'));
        node.dataset.messageId = model.id;
        node.className = model.isThinking ? 'thinking' : '';
        return node;
    };
    const user = render(message);
    const calls = [];
    let rows;
    const preview = createMainChatPreview({
        root, input, render, selected: () => ({ name: '甲' }), history: () => [message],
        showRows: next => { rows = next; }, update() {},
        command: async (name, body) => { calls.push([name, body]); return result; },
        manager: {
            getSentDraft: id => id === 'q' ? { content: '完整排队原文' } : null,
            restoreSentDrafts(messages, scope, alreadyDisplayed) {
                input.value = [...messages.filter(m => !alreadyDisplayed?.has(m.id)).map(m => m.content), input.value].filter(Boolean).join('\n\n');
            },
        },
    });
    return { preview, user, root, input, calls, rows: () => rows };
}

test('点击当场显示，首帧在回执之前也接管同一个气泡，第二次发送只有一行', t => {
    const { preview, root, rows } = fixture(t);
    const local = preview.begin(message);
    const node = root.lastChild;
    assert.ok(node.classList.contains('thinking'));
    assert.ok(preview.busy());
    const row = preview.enqueue({}, { id: 'q', content: '第二句' });
    assert.equal(rows().length, 1);
    assert.equal(root.children.length, 2);
    preview.start(turn, { id: turn.id });
    preview.submitted(local, { success: true, id: 'entry' });
    assert.equal(root.lastChild, node);
    assert.equal(node.dataset.messageId, 'reply');
    preview.setRows([{ message: row.message, entryId: 'e2' }]);
    assert.equal(rows().length, 1);
    preview.setRows([]);
    assert.equal(rows().length, 0);
});

test('首帧之前按停止，先退回原文再等回复标识，核心拒绝则恢复原状', async t => {
    const { preview, user, input, calls } = fixture(t, { success: false });
    input.value = '新字';
    const local = preview.begin(message);
    const stopping = preview.stop({ ...stop, reply: local.id });
    assert.equal(input.value, '提问\n\n新字');
    assert.ok(user.classList.contains('regenerate-hidden'));
    assert.equal(calls.length, 0);
    preview.start(turn, { id: turn.id });
    await stopping;
    assert.deepEqual(calls, [['stop', stop]]);
    assert.equal(input.value, '新字');
    assert.equal(user.className, '');
});

test('普通停止与退回排队不等命令，迟到的退回帧不覆盖编辑、不重复添加', async t => {
    const { preview, root, input, rows } = fixture(t);
    preview.begin(message);
    preview.start({ ...turn, questionAgeMs: 5000 }, { id: turn.id });
    root.lastChild.className = 'streaming';
    preview.setRows([{ entryId: 'e', message: { id: 'q', role: 'user', content: '截断' } }]);
    const stopping = preview.stop(stop);
    assert.equal(root.lastChild.className, '');
    assert.equal(input.value, '完整排队原文');
    assert.equal(rows().length, 0);
    input.value += '，接着写';
    await stopping;
    preview.end({ id: 'reply', phase: 'cancelled' });
    preview.setRows([]);
    preview.restore([{ id: 'q', content: '完整排队原文' }], {});
    assert.equal(input.value, '完整排队原文，接着写');
});

test('首帧之前已点停止，随后提交被拒，原文只放回一次并保留编辑', async t => {
    for (const edit of ['', '补写']) {
        const { preview, input, calls } = fixture(t);
        const local = preview.begin(message);
        const stopping = preview.stop({ ...stop, reply: local.id });
        input.value += edit;
        preview.submitted(local, null);
        preview.restore([message], {});
        await stopping;
        assert.equal(input.value, '提问' + edit);
        assert.equal(calls.length, 0);
    }
});

test('排队只有来信，核心改做普通停止时不等退回帧', async t => {
    const { preview, input } = fixture(t);
    preview.begin(message);
    preview.start(turn, { id: turn.id });
    preview.setRows([{ entryId: 'letter', message: { id: 'q', role: 'assistant' } }]);
    await preview.stop(stop);
    assert.equal(input.value, '提问');
    preview.end({ id: 'reply', phase: 'cancelled' });
    assert.equal(input.value, '');
    assert.equal(preview.stopping('reply'), false);
});

test('续写被拒、排队没收下或核心只做普通停止时，撤掉对应预览', async t => {
    const { preview, root, input, user, rows } = fixture(t);
    preview.submitted(preview.begin(), { success: false });
    assert.equal(root.children.length, 1);
    preview.submitted(preview.enqueue({}, message), { success: false });
    assert.equal(rows().length, 0);
    preview.begin(message);
    preview.start(turn, { id: turn.id });
    await preview.stop(stop);
    assert.equal(input.value, '提问');
    preview.end({ id: 'reply', phase: 'cancelled' });
    assert.equal(input.value, '');
    assert.equal(user.className, '');
});
