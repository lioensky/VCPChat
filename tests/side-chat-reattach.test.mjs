// 侧聊刷新后接回正在生成的回复：真实的侧聊界面、宿主、订阅层和历史队列，只替换渲染、Electron 与网络。
import assert from 'node:assert/strict';
import test from 'node:test';
import { waitFor } from './helpers/wait-for.mjs';
import { body, createWorld, pause } from './helpers/side-chat-history-simulation.mjs';

const texts = history => history.map(body);
const view = page => {
    const { doc } = page, bubbles = () => [...doc.querySelectorAll('.message-item')];
    return {
        ids: () => bubbles().map(item => item.dataset.messageId),
        text: () => bubbles().at(-1)?.dataset.text,
        mark: () => bubbles().at(-1)?.dataset.vcpPersistenceState,
        stop: doc.querySelector('.side-chat-stop-btn'),
        badge: doc.querySelector('.side-chat-persistence-badge'),
        status: () => doc.querySelector('.side-chat-status-text').textContent,
    };
};
/** 问一句、写出一半、刷新，等画面接回。history 之外的写盘都记在 writes 里。 */
async function reloaded(t, { half = '前半', history = [] } = {}) {
    const writes = [];
    const world = await createWorld({ history, onWrite: value => writes.push(texts(value)) });
    t.after(() => world.close());
    let page = await world.open();
    await waitFor(() => !page.doc.querySelector('.side-chat-send-btn').disabled);
    world.submit('问');
    await waitFor(() => world.streams.length === 1);
    if (half) world.write(world.streams[0], half);
    await pause(30);
    page = await world.open();
    await waitFor(() => view(page).text() === half, { message: '没有接回' });
    return { world, page, writes, stream: world.streams[0], ui: view(page), file: world.file };
}

test('刷新后先补齐已有正文再继续，写完只存一次，始终一个气泡', async t => {
    const { world, page, writes, stream, ui, file } = await reloaded(t, { history: undefined });
    const before = ui.ids();
    assert.deepEqual([ui.stop.hidden, page.busy()], [false, true]);
    world.write(stream, '，后半');
    await waitFor(() => ui.text() === '前半，后半');
    // 再次刷新，从头补齐
    const next = await world.open(), again = view(next);
    await waitFor(() => again.text() === '前半，后半');
    world.write(stream, '。');
    await waitFor(() => again.text() === '前半，后半。');
    let saves = 0;
    const { persist, save } = { persist: 'topicAdmissionPersistAssistant', save: 'saveChatHistory' };
    for (const name of [persist, save]) { const call = next.raw.api[name]; next.raw.api[name] = (...args) => { saves++; return call(...args); }; }
    const node = next.doc.querySelector(`[data-message-id="${again.ids().at(-1)}"]`);
    world.finish(stream);
    await waitFor(() => !next.busy());
    assert.deepEqual(texts(file.read()).slice(-2), ['问', '前半，后半。']);
    assert.deepEqual([writes.filter(value => value.includes('前半，后半。')).length, saves], [1, 0], '只有宿主写，写一次');
    assert.deepEqual(again.ids(), before);
    assert.equal(node.isConnected, true, '就地收尾，不重画');
    assert.deepEqual(next.live(), file.read());
    assert.deepEqual([again.stop.hidden, again.badge.hidden, again.mark()], [true, true, 'saved']);
});

test('接回后停止：留下已生成的部分，可以接着问', async t => {
    const { world, page, stream, ui, file } = await reloaded(t);
    ui.stop.click();
    await waitFor(() => !page.busy());
    assert.deepEqual(texts(file.read()), ['问', '前半']);
    assert.equal(file.read()[1].finishReason, 'cancelled');
    assert.equal(ui.ids().length, 2);
    world.write(stream, '迟到');
    world.submit('再问');
    await waitFor(() => world.streams.length === 2);
    world.write(world.streams[1], '答');
    world.finish(world.streams[1]);
    await waitFor(() => file.read().length === 4);
    assert.deepEqual(texts(file.read()), ['问', '前半', '再问', '答']);
});

test('还没有正文就断线：撤掉气泡并说明原因', async t => {
    const { page, stream, ui, file } = await reloaded(t, { half: '' });
    assert.equal(ui.ids().length, 2);
    stream.controller.error(new Error('断线'));
    await waitFor(() => !page.busy());
    assert.equal(ui.ids().length, 1);
    assert.match(ui.status(), /没有生成/);
    assert.deepEqual([texts(file.read()), texts(page.live())], [['问'], ['问']]);
});

/** 接回之后写盘失败一次。 */
async function unsaved(t) {
    const context = await reloaded(t), { world, page, stream, ui } = context;
    world.f.control.failWrites = 1;
    world.write(stream, '，后半');
    world.finish(stream);
    await waitFor(() => !ui.badge.hidden && !page.busy());
    assert.deepEqual([ui.mark(), ui.stop.hidden, ui.ids().length], ['unsaved', true, 2]);
    assert.match(ui.status(), /还没存上，应用会每分钟重试$/);
    return context;
}

test('接回后没存上：标记和重试与刷新前相同；重试不成仍由应用收着，再刷新也还在', async t => {
    const { world, page, ui, file } = await unsaved(t);
    world.f.control.failWrites = 1;
    ui.badge.click();
    await waitFor(() => world.f.control.failWrites === 0);
    await waitFor(() => /每分钟重试/.test(ui.status()) && !page.busy());
    const next = await world.open(), again = view(next);
    await waitFor(() => !again.badge.hidden && !next.busy());
    assert.deepEqual([again.text(), again.mark(), again.ids().length], ['前半，后半', 'unsaved', 2]);
    again.badge.click();
    await waitFor(() => again.badge.hidden && !next.busy());
    assert.deepEqual(texts(file.read()), ['问', '前半，后半']);
    assert.deepEqual([again.mark(), again.ids().length, next.handle.hasActiveOperation()], ['saved', 2, false]);
});

test('接回后没存上时接着问：发给模型的上文里有它，补存后顺序不变', async t => {
    const { world, page, ui, file } = await unsaved(t);
    world.submit('再问');
    await waitFor(() => world.streams.length === 2);
    assert.match(JSON.stringify(world.sent.at(-1)), /问.*前半，后半.*再问/);
    assert.deepEqual(texts(file.read()), ['问', '再问'], '那一条不由界面写');
    world.write(world.streams[1], '答');
    world.finish(world.streams[1]);
    await waitFor(() => file.read().length === 3 && !page.busy());
    assert.equal(ui.badge.hidden, false, '新一轮的结果不盖掉提示');
    ui.badge.click();
    await waitFor(() => file.read().length === 4 && !page.busy() && !page.handle.hasActiveOperation());
    assert.deepEqual([texts(file.read()), texts(page.live()), ui.badge.hidden], [['问', '前半，后半', '再问', '答'], ['问', '前半，后半', '再问', '答'], true]);
});

test('接回后没存上时删掉或重新回复：应用过后不再把它写回', async t => {
    for (const [action, diskWorks] of [['delete', true], ['delete', false], ['regenerate', false]]) await t.test(`${action} ${diskWorks}`, async inner => {
        const { world, page, ui, file } = await unsaved(inner);
        if (!diskWorks) world.f.control.failWrites = 1;
        world.menu(page.live().at(-1).id, action).click();
        if (action === 'regenerate') {
            await waitFor(() => world.streams.length === 2);
            world.write(world.streams[1], '新答');
            world.finish(world.streams[1]);
        }
        const expected = action === 'delete' ? ['问'] : ['问', '新答'];
        await waitFor(() => !page.handle.hasActiveOperation() && ui.badge.hidden);
        await pause(50);
        assert.deepEqual([texts(file.read()), texts(page.live())], [expected, expected]);
        assert.equal(ui.ids().length, expected.length);
        const next = await world.open();
        await waitFor(() => next.live().length === expected.length && !next.busy());
        assert.equal(next.handle.hasActiveOperation(), false);
    });
});
