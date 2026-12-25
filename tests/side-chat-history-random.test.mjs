// 侧聊归应用级宿主后的历史写入。失败时按提示用同一种子重放：node tests/helpers/side-chat-history-simulation.mjs <种子>
import assert from 'node:assert/strict';
import test from 'node:test';
import { waitFor } from './helpers/wait-for.mjs';
import { body, createWorld, pause, simulate } from './helpers/side-chat-history-simulation.mjs';

const texts = history => history.map(body);

test('一条没存上，磁盘恢复后再问：两条都存上、顺序不变，发给模型的上文里也有它', async () => {
    for (const recovered of [true, false]) {
        const world = await createWorld({ history: [] }), { f, file, streams } = world;
        try {
            const page = await world.open(), badge = page.doc.querySelector('.side-chat-persistence-badge');
            await waitFor(() => !page.doc.querySelector('.side-chat-send-btn').disabled);
            const answer = async (question, reply) => {
                const count = streams.length;
                world.submit(question);
                await waitFor(() => streams.length > count);
                world.write(streams[count], reply);
                return () => world.finish(streams[count]);
            };
            const finish = await answer('问1', '甲');
            f.control.failWrites = 1;
            finish();
            await waitFor(() => !badge.hidden && !page.busy());
            assert.deepEqual(texts(file.read()), ['问1']);
            if (!recovered) { // 还没恢复：提问也存不上，退回输入框，“甲”和提示都还在
                f.control.failWrites = 1;
                world.submit('问2');
                await waitFor(() => f.control.failWrites === 0 && !page.busy());
                assert.equal(page.doc.querySelector('.side-chat-textarea').value, '问2');
                assert.equal(badge.hidden, false);
                assert.deepEqual(texts(page.live()), ['问1', '甲']);
            }
            (await answer('问2', '乙'))();
            await waitFor(() => file.read().length === 4 && !page.busy());
            assert.deepEqual(texts(file.read()), ['问1', '甲', '问2', '乙']);
            assert.deepEqual(texts(page.live()), ['问1', '甲', '问2', '乙']);
            assert.match(JSON.stringify(world.sent.at(-1)), /问1.*甲.*问2/);
            assert.deepEqual([badge.hidden, page.handle.getUnsavedStatus().hasUnsavedChanges], [true, false]);
        } finally { await world.close(); }
    }
});

test('一条没存上时：存它不会带回已从磁盘删掉的消息；删掉它就不再提示', async () => {
    const world = await createWorld(), { f, file, streams } = world;
    try {
        const page = await world.open(), badge = page.doc.querySelector('.side-chat-persistence-badge');
        await waitFor(() => !page.doc.querySelector('.side-chat-send-btn').disabled);
        for (const last of ['重试', '删除']) {
            const count = streams.length;
            world.submit('问');
            await waitFor(() => streams.length > count);
            world.write(streams[count], `答${count}`);
            f.control.failWrites = 1;
            world.finish(streams[count]);
            await waitFor(() => !badge.hidden && !page.busy());
            const [removed] = file.read();
            file.write(file.read().slice(1)); // 别处删的，界面还不知道
            if (last === '重试') badge.click();
            else world.menu(page.live().at(-1).id, 'delete').click();
            await waitFor(() => badge.hidden);
            assert.equal(file.read().some(message => message.id === removed.id), false);
            assert.equal(texts(file.read()).includes(`答${count}`), last === '重试');
        }
    } finally { await world.close(); }
});

test('没存上的那条被重新回复换掉后，排队中的保存不会把它写回；重新回复没成时仍提示没存上', async () => {
    for (const accepted of [true, false]) {
        let wait = 0; // 改附件的那次读得慢，重新回复先存上
        const world = await createWorld({ lag: () => { const ms = wait; wait = 0; return ms; } }), { f, file, streams } = world;
        try {
            const page = await world.open(), badge = page.doc.querySelector('.side-chat-persistence-badge');
            await waitFor(() => !page.doc.querySelector('.side-chat-send-btn').disabled);
            world.submit('问');
            await waitFor(() => streams.length === 1);
            world.write(streams[0], '甲');
            f.control.failWrites = 1;
            world.finish(streams[0]);
            await waitFor(() => !badge.hidden && !page.busy());
            if (accepted) {
                wait = 80;
                void page.commitAttachment({ mode: 'cow-cascade', oldHash: 'h0', updatedAttachment: { id: 'k', src: 'k', name: 'k', hash: 'k' } });
                await waitFor(() => wait === 0);
            } else f.control.failWrites = 1;
            world.menu('sr1', 'regenerate').click();
            if (accepted) {
                await waitFor(() => streams.length === 2);
                world.write(streams[1], '乙');
                world.finish(streams[1]);
                await waitFor(() => file.read().some(message => body(message) === '乙'));
            } else await waitFor(() => f.control.failWrites === 0 && page.live().length === 8);
            await waitFor(() => !page.busy() && page.handle.hasActiveOperation() === !accepted); // 仍没存上的，退出前要提醒
            await pause(200);
            assert.equal(texts(file.read()).includes('甲'), false);
            assert.equal(texts(page.live()).includes('甲'), !accepted);
            assert.deepEqual([badge.hidden, page.handle.getUnsavedStatus().hasUnsavedChanges], [accepted, !accepted]);
            if (accepted) continue;
            badge.click();
            await waitFor(() => badge.hidden);
            assert.equal(body(file.read().at(-1)), '甲');
        } finally { await world.close(); }
    }
});

test('同一条消息的编辑和改附件重叠，先存后存都不互相还原', async () => {
    for (const editFirst of [true, false]) {
        const world = await createWorld(), { file } = world;
        try {
            const page = await world.open();
            await waitFor(() => !page.doc.querySelector('.side-chat-send-btn').disabled);
            const edit = () => {
                world.menu('sq0', 'edit').click();
                page.doc.querySelector('.message-edit-textarea').value = '改过';
                page.doc.querySelector('[data-side-chat-edit="save"]').click();
            };
            const attach = () => { void page.commitAttachment({ mode: 'cow-cascade', oldHash: 'h0', updatedAttachment: { id: 'b', src: 'b.txt', name: 'b.txt', hash: 'k' } }); };
            for (const change of editFirst ? [edit, attach] : [attach, edit]) change();
            await waitFor(() => !page.handle.hasActiveOperation());
            await pause(20);
            for (const [message] of [file.read(), page.live()]) assert.deepEqual([message.content, message.attachments[0].name], ['改过', 'b.txt']);
        } finally { await world.close(); }
    }
});

test('随机时序：没有丢失、复活、还原、半截', async () => {
    for (const seed of [1, 2, 3, 4]) {
        for (const core of ['rust', 'js']) {
            const { violations } = await simulate(seed, { core });
            assert.deepEqual(violations, [], `重放：种子 ${seed}，${core}`);
        }
    }
});
