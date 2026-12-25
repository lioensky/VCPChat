// 同一页面里关掉侧聊标签再重开：不残留、不丢。分支标签关掉不删记录。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { waitFor } from './helpers/wait-for.mjs';
import { body, createWorld, pause } from './helpers/side-chat-history-simulation.mjs';

const require = createRequire(import.meta.url);
const { createStreamRuntime } = require('../modules/services/streamRuntime');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue.js');
const texts = history => history.map(body);
/** 流式数据面的两种实现，每条都各跑一遍。 */
const CORES = ['rust', 'js'];
const HOSTED = [['归宿主', {}], ['开关关', { settings: { sideChatStreamHost: false } }]];

async function asked(options) {
    const world = await createWorld({ history: [], fork: true, ...options }), page = await world.open();
    await waitFor(() => page.ready());
    world.submit('问');
    await waitFor(() => world.streams.length === 1);
    await pause(40);
    return { world, page, badge: () => page.doc.querySelector('.side-chat-persistence-badge') };
}
/** 下一次写盘先等 delay 毫秒再失败；never 时一直失败，直到 restore()。 */
function failWrite(world, delay, never = false) {
    const queue = world.f.queue, real = queue.write;
    let done = false;
    queue.write = async (...args) => {
        if (done) return real.call(queue, ...args);
        if (!never) done = true;
        await pause(delay);
        throw new Error('磁盘已满');
    };
    return () => { done = true; };
}

for (const core of CORES) for (const [name, hosted] of HOSTED) {
    const mode = `${name}，${core}`, options = { ...hosted, core };
    test(`${mode}：首字前停止后马上关标签重开，输入框可用，也不算未完成的工作`, async () => {
        const { world, page } = await asked(options);
        try {
            assert.equal((await page.reopen()).closed, true);
            await waitFor(() => page.ready() && !page.busy());
            assert.equal(world.f.activeSide(), false, '退出时不再确认');
            assert.equal(world.f.tasks().length, 0);
            assert.deepEqual(texts(page.live()).filter(value => value === '思考中'), []);
            world.submit('再问');
            await waitFor(() => world.streams.length === 2);
            world.write(world.streams[1], '答');
            world.finish(world.streams[1]);
            await waitFor(() => texts(world.file.read()).at(-1) === '答' && !page.busy());
        } finally { await world.close(); }
    });

    test(`${mode}：正在保存时关标签、保存又失败，不让关，重试后存上`, async () => {
        const { world, page, badge } = await asked(options);
        try {
            world.write(world.streams[0], '一整条回复');
            await pause(40);
            failWrite(world, 120);
            world.finish(world.streams[0]);
            await pause(40);
            assert.deepEqual(await page.reopen(), { closed: false, reason: 'UNSAVED_CHANGES' });
            assert.equal(badge().hidden, false);
            badge().click();
            await waitFor(() => badge().hidden);
            assert.deepEqual(texts(world.file.read()), ['问', '一整条回复']);
            assert.equal((await page.reopen()).closed, true);
            await waitFor(() => texts(page.live()).length === 2);
        } finally { await world.close(); }
    });
}

for (const core of CORES) test(`${core}：不经确认直接拆掉、保存又失败：宿主收着，重开的界面看得到，也能补存`, async () => {
    const { world, page, badge } = await asked({ core });
    try {
        world.write(world.streams[0], '一整条回复');
        await pause(40);
        const restore = failWrite(world, 100, true);
        world.finish(world.streams[0]);
        await pause(30);
        await page.handle.dispose('side-pane-context');
        page.doc.getElementById('mount').replaceChildren();
        await page.mount();
        await waitFor(() => texts(page.live()).includes('一整条回复') && !badge().hidden);
        assert.equal(world.f.activeSide(), true);
        restore();
        badge().click();
        await waitFor(() => badge().hidden);
        assert.deepEqual(texts(world.file.read()), ['问', '一整条回复']);
        await waitFor(() => !world.f.activeSide());
    } finally { await world.close(); }
});

for (const core of CORES) test(`${core}：宿主没存上一条时助手改为非流式：下一问和它的回答不会盖掉那一条`, async () => {
    const { world } = await asked({ core });
    try {
        world.write(world.streams[0], '甲');
        await pause(40);
        const restore = failWrite(world, 0, true);
        world.streamOutput = false;
        await world.open(); // 刷新后才收完，由宿主保存
        world.finish(world.streams[0]);
        const page = world.page, badge = page.doc.querySelector('.side-chat-persistence-badge');
        await waitFor(() => texts(page.live()).includes('甲') && !badge.hidden && !page.busy());
        restore();
        world.f.network.respond = () => Response.json({ choices: [{ message: { content: '乙' } }] });
        world.submit('问2');
        await waitFor(() => texts(world.file.read()).includes('乙') && !page.busy());
        assert.equal(texts(page.live()).includes('甲'), true, '界面上还在');
        if (!badge.hidden) badge.click();
        await waitFor(() => texts(world.file.read()).includes('甲'));
        assert.deepEqual(texts(world.file.read()), ['问', '甲', '问2', '乙']);
    } finally { await world.close(); }
});

for (const core of CORES) test(`${core}：回复交给界面重试期间一直留着另存：强制结束后并回；存上、删掉、放弃、换掉之后不再回来`, async () => {
    const logger = { warn() {}, error() {} };
    for (const then of ['重试', '再问', '删除', '放弃', '重新回复']) {
        let runtime;
        const { world, page, badge } = await asked({ core, runtime: ({ root, userData }) => (runtime = createStreamRuntime({ logger,
            settings: { recovery: true }, dir: path.join(root, 'stream-runtime'), pendingDir: `${userData}.pending`, timing: { partials: { saveEveryMs: 5 } } })) });
        const root = world.f.root, dir = path.join(root, 'UserData.pending');
        const setAside = () => { try { return fs.readdirSync(dir).map(name => fs.readFileSync(path.join(dir, name), 'utf8')).join().includes('一整条回复'); } catch { return true; } };
        /** 这时强制结束再打开，磁盘上有什么。在一份拷贝上看。 */
        const restarted = async () => {
            const copy = `${root}-copy`;
            fs.cpSync(root, copy, { recursive: true });
            try {
                const queue = new HistoryMutationQueue({ userDataDir: path.join(copy, 'UserData'), logger });
                await queue.mergePending();
                const scope = { itemType: 'agent', itemId: 'agent-a', topicId: 'sidechat_1700000000000_ab12' }, history = await queue.read(scope);
                await queue.dispose();
                return texts(history);
            } finally { fs.rmSync(copy, { recursive: true, force: true }); }
        };
        try {
            world.write(world.streams[0], '一整条回复');
            await pause(40);
            failWrite(world, 0);
            world.finish(world.streams[0]);
            await waitFor(() => !badge().hidden && !page.busy());
            await pause(100);
            assert.deepEqual(texts(world.file.read()), ['问']);
            assert.deepEqual(await restarted(), ['问', '一整条回复'], '没存上时强制结束');
            const reply = page.live().at(-1).id;
            if (then === '重试') badge().click();
            if (then === '删除') world.menu(reply, 'delete').click();
            if (then === '放弃') badge().dispatchEvent(new page.dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
            if (then === '重新回复') world.menu(reply, 'regenerate').click();
            if (then === '再问') world.submit('再问');
            await waitFor(() => !setAside());
            if (then === '重新回复') { await waitFor(() => world.streams.length === 2); world.write(world.streams[1], '新回复'); world.finish(world.streams[1]); }
            await waitFor(() => badge().hidden);
            assert.equal((await restarted()).filter(value => value === '一整条回复').length, ['重试', '再问'].includes(then) ? 1 : 0, then);
        } finally { await runtime.dispose(); await world.close(); }
    }
});

for (const core of CORES) test(`${core}：新发送的回复署助手名，不是助手 ID`, async () => {
    for (const streamOutput of [true, false]) {
        const world = await createWorld({ core, history: [] });
        world.streamOutput = streamOutput;
        try {
            const page = await world.open();
            if (!streamOutput) world.f.network.respond = () => Response.json({ choices: [{ message: { content: '答' } }] });
            await waitFor(() => page.ready());
            world.submit('问');
            if (streamOutput) {
                await waitFor(() => world.streams.length === 1);
                assert.equal(page.live().at(-1).name, '甲助手', '等首字时气泡上也是');
                world.write(world.streams[0], '答');
                world.finish(world.streams[0]);
            }
            await waitFor(() => world.file.read().length === 2);
            assert.equal(world.file.read()[1].name, '甲助手');
        } finally { await world.close(); }
    }
});

for (const core of CORES) test(`${core}：没存上后刷新、崩溃或标签被拆掉，重开看得到并标明，能重试也能删除，退出后不重复`, async () => {
    for (const how of ['刷新', '崩溃', '拆掉']) for (const then of ['重试', '删除', '退出']) {
        const { world, page: first, badge } = await asked({ core });
        try {
            world.write(world.streams[0], '一整条回复');
            await pause(40);
            const restore = failWrite(world, 0, true);
            world.finish(world.streams[0]);
            await waitFor(() => !badge().hidden && !first.busy());
            if (how === '拆掉') {
                await first.handle.dispose('side-pane-context');
                first.doc.getElementById('mount').replaceChildren();
                await first.mount();
            } else {
                if (how === '崩溃') world.f.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
                await world.open();
            }
            const page = world.page, mark = page.doc.querySelector('.side-chat-persistence-badge');
            await waitFor(() => texts(page.live()).includes('一整条回复') && !mark.hidden && !page.busy(), `${how}：重开看不到`);
            assert.match(mark.textContent, /保存失败/);
            assert.deepEqual(texts(page.live()), ['问', '一整条回复']);
            restore();
            if (then === '重试') mark.click();
            if (then === '删除') world.menu(page.live().at(-1).id, 'delete').click();
            if (then === '退出') { world.f.queue.beginQuit(world.f.chat.partialReplies()); world.f.queue.flushForQuit(); }
            else await waitFor(() => mark.hidden);
            const expected = then === '删除' ? ['问'] : ['问', '一整条回复'];
            await waitFor(() => texts(world.file.read()).join() === expected.join(), `${how}，${then}`);
            await pause(50);
            world.f.queue.flushForQuit();
            assert.deepEqual(texts(world.file.read()), expected, `${how}，${then}`);
        } finally { await world.close(); }
    }
});

for (const core of CORES) test(`${core}：没存上后，窗口刚发出删除就刷新：宿主不再写回`, async () => {
    const { world, page, badge } = await asked({ core });
    try {
        world.write(world.streams[0], '一整条回复');
        await pause(40);
        failWrite(world, 0);
        world.finish(world.streams[0]);
        await waitFor(() => !badge().hidden && !page.busy());
        const queue = world.f.queue, real = queue.write;
        queue.write = async (...args) => { await pause(80); return real.call(queue, ...args); };
        world.menu(page.live().at(-1).id, 'delete').click();
        await waitFor(() => queue.waiting.size || queue.queues.size);
        await world.open();
        await waitFor(() => world.page.ready());
        await pause(200);
        assert.deepEqual(texts(world.file.read()), ['问']);
        assert.deepEqual(texts(world.page.live()), ['问']);
        assert.equal(world.f.activeSide(), false);
    } finally { await world.close(); }
});
