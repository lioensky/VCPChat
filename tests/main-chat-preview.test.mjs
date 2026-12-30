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
        node.previewModel = model;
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

test('重新回复等待首包期间切回话题或视图重连：turn.replaces 收起已上屏与后分批插入的旧气泡，失败时原地还原', async t => {
    const { preview, root } = fixture(t);
    const doc = root.ownerDocument;
    const specialId = 'a_old_"quote"\\slash_\u200B_zw';
    const tailBubble = root.appendChild(doc.createElement('div'));
    tailBubble.dataset.messageId = 'a_tail';

    // 切回话题时新渲染的 DOM 没有点击时的 regenerate-hidden，start 接手应立即收起
    preview.start({ id: 'regen_1', entryId: 'e_regen', questionAgeMs: 0, replaces: [specialId, 'a_tail'] }, { id: 'regen_1' });
    assert.equal(tailBubble.classList.contains('regenerate-hidden'), true);
    assert.equal(tailBubble.dataset.pendingReplacement, 'regen_1');

    // 分批历史加载随后往顶部插入更早的待替换气泡（含引号/反斜杠/零宽字符标识），应在同一微任务内自动收起
    const olderBubble = doc.createElement('div');
    olderBubble.dataset.messageId = specialId;
    root.insertBefore(olderBubble, root.firstChild);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(olderBubble.classList.contains('regenerate-hidden'), true);
    assert.equal(olderBubble.dataset.pendingReplacement, 'regen_1');

    // 视图闪断重连：reset 先揭开，重连首帧再次 start 仍能可靠收起
    preview.reset();
    assert.equal(tailBubble.classList.contains('regenerate-hidden'), false);
    assert.equal(olderBubble.classList.contains('regenerate-hidden'), false);
    preview.start({ id: 'regen_1', entryId: 'e_regen', questionAgeMs: 0, replaces: [specialId, 'a_tail'] }, { id: 'regen_1' });
    assert.equal(tailBubble.classList.contains('regenerate-hidden'), true);
    assert.equal(olderBubble.classList.contains('regenerate-hidden'), true);

    // 请求未发出即失败收尾：全部原地还原，且观察器已断开不再误伤后续节点
    preview.end({ id: 'regen_1', phase: 'failed' });
    assert.equal(tailBubble.classList.contains('regenerate-hidden'), false);
    assert.equal(olderBubble.classList.contains('regenerate-hidden'), false);
    assert.equal(tailBubble.dataset.pendingReplacement, undefined);
    assert.equal(olderBubble.dataset.pendingReplacement, undefined);

    const afterEnd = doc.createElement('div');
    afterEnd.dataset.messageId = 'a_tail';
    root.appendChild(afterEnd);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(afterEnd.classList.contains('regenerate-hidden'), false);
});

test('圈人首位访客首屏署名正确，流式接管复用同一气泡', t => {
    const { preview, root } = fixture(t);
    const guest = { agentId: 'b', name: '乙', avatarUrl: 'b.png', avatarColor: 'blue' };
    preview.begin(message, guest);
    const node = root.lastChild;
    assert.equal(node.previewModel.isGuestMessage, true);
    for (const [key, value] of Object.entries(guest)) assert.equal(node.previewModel[key], value);
    preview.start(turn, { ...guest, isGuestMessage: true });
    assert.equal(root.lastChild, node);
    assert.equal(node.dataset.messageId, turn.id);
});

test('首帧为访客时移除错误主场占位，停止仍交给真实回复', async t => {
    const { preview, root, calls } = fixture(t);
    const local = preview.begin(message);
    const node = root.lastChild;
    const stopping = preview.stop({ ...stop, reply: local.id });
    preview.start(turn, { agentId: 'b', isGuestMessage: true });
    await stopping;
    assert.equal(node.isConnected, false);
    assert.deepEqual(calls, [['stop', stop]]);
});

test('合并提交沿用首条 ID，投影先到或回执先到都不残留第二条', t => {
    for (const first of [true, false]) {
        const { preview, rows } = fixture(t);
        const row = preview.enqueue({}, { id: 'u2', role: 'user', content: '后' });
        const merged = [{ entryId: 'e', message: { id: 'u1', role: 'user', content: '前\n后' } }];
        if (first) preview.setRows(merged);
        preview.submitted(row, { success: true, queued: true, id: 'e', messageId: 'u1' });
        if (!first) preview.setRows(merged);
        assert.deepEqual(rows(), merged);
    }
});
