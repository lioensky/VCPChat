// 本次运行里没存上、已登记等着并回的回复：各种退出时机都不能丢。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { waitFor } from './helpers/wait-for.mjs';

const require = createRequire(import.meta.url);
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue.js');
const { createStreamRuntime } = require('../modules/services/streamRuntime');
const { createStreamSubscriptions } = require('../modules/services/streamSubscriptions.js');
const { createGroupStreamHost } = require('../Groupmodules/groupStreamHost.js');

const scope = { itemType: 'group', itemId: 'g1', topicId: 't1' };
const user = (id, timestamp) => ({ id, role: 'user', content: id, timestamp });
const reply = { id: 'r1', role: 'assistant', content: '完整', timestamp: 2 };
const logger = { warn() {}, error() {}, info() {}, log() {} };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const refuse = code => { throw Object.assign(new Error(code), { code }); };

function setup(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vchat-unsaved-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    const userDataDir = path.join(root, 'UserData'), pendingDir = `${userDataDir}.pending`;
    const queue = new HistoryMutationQueue({ userDataDir, logger }), file = queue.getHistoryPath('g1', 't1');
    queue.retryMs = 60000;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify([user('u1', 1)]));
    fs.mkdirSync(pendingDir);
    const aside = path.join(pendingDir, 'z-1.json'), move = queue.moveIntoPlace.bind(queue), disk = { blocked: false };
    queue.moveIntoPlace = async (...args) => (disk.blocked ? refuse('ENOSPC') : move(...args));
    return { root, queue, file, aside, disk, pendingDir,
        setAside: value => fs.writeFileSync(aside, JSON.stringify({ scope, replies: [value] })),
        /** 登记一条，当场并回没成。 */
        async adopt() {
            disk.blocked = true;
            queue.adopt({ scope, message: reply, file: aside });
            await waitFor(() => queue.merging.get(file)); // 已排下一次重试
            disk.blocked = false;
        },
        async restarted() {
            const next = new HistoryMutationQueue({ userDataDir, logger });
            await next.mergePending();
            await next.dispose();
            return JSON.parse(fs.readFileSync(file, 'utf8')).map(({ id, content }) => (id === 'r1' ? content : id));
        },
    };
}

test('写盘途中登记、又被读过：这时退出，或这次写盘照常写完，都不丢', async t => {
    for (const quit of [true, false]) {
        const f = setup(t);
        f.setAside(reply);
        let go;
        const move = f.queue.moveIntoPlace;
        f.queue.moveIntoPlace = async (...args) => {
            await new Promise(resolve => { go = resolve; });
            return quit ? refuse('EPERM') : move(...args);
        };
        const writing = f.queue.mutate(scope, history => [...history, user('u2', 3)]).catch(() => {});
        await waitFor(() => go);
        f.queue.adopt({ scope, message: reply, file: f.aside });
        await f.queue.read(scope);
        if (quit) f.queue.flushForQuit();
        go();
        f.queue.moveIntoPlace = move;
        await writing;
        assert.deepEqual(await f.restarted(), ['u1', '完整', 'u2']);
    }
});

test('排着的整份保存早于登记：不当作用户删掉；读过之后的保存里没有它才算', async t => {
    for (const quit of [true, false]) for (const late of [false, true]) {
        const f = setup(t);
        f.setAside(reply);
        let go;
        const blocking = f.queue.run(scope, () => new Promise(resolve => { go = resolve; }));
        await waitFor(() => go);
        const save = () => f.queue.replace(scope, [user('u1', 1), user('u2', 3)]);
        const saving = late ? null : save();
        f.queue.adopt({ scope, message: reply, file: f.aside });
        await f.queue.read(scope);
        const saved = saving ?? save();
        if (quit) f.queue.flushForQuit();
        go();
        await Promise.all([blocking, saved]);
        await f.queue.dispose();
        assert.deepEqual(await f.restarted(), late ? ['u1', 'u2'] : ['u1', '完整', 'u2'], `退出 ${quit}，登记后保存 ${late}`);
    }
});

test('另存没写成或只到一半：腾出空间后马上退出，写进历史的是完整的一条', async t => {
    for (const half of [false, true]) {
        const f = setup(t);
        if (half) f.setAside({ ...reply, content: '完', finishReason: 'interrupted' });
        await f.adopt();
        await f.queue.finishForQuit();
        assert.deepEqual(await f.restarted(), ['u1', '完整']);
    }
});

test('另存没写成，退出时历史也写不进去，或话题已归档：重写另存，之后并回', async t => {
    for (const archived of [false, true]) {
        const f = setup(t);
        await f.adopt();
        const topic = path.dirname(f.file), owner = path.dirname(path.dirname(topic)), kept = path.join(owner, 'archived-topics', 't1');
        if (archived) { fs.mkdirSync(path.dirname(kept)); fs.renameSync(topic, kept); }
        else f.queue.writeSync = () => refuse('EPERM');
        f.queue.flushForQuit({ last: true });
        if (archived) fs.renameSync(kept, topic);
        assert.deepEqual(await f.restarted(), ['u1', '完整']);
    }
});

test('退出已经开始才交来的，也随最后一次写入存上', async t => {
    const f = setup(t);
    f.queue.beginQuit();
    f.queue.adopt({ scope, message: reply, file: f.aside });
    await f.queue.finishForQuit();
    assert.deepEqual(await f.restarted(), ['u1', '完整']);
});

test('群聊回复收完时磁盘已满：腾出空间后马上正常退出，重启后是完整的一条', async t => {
    const f = setup(t);
    const runtime = createStreamRuntime({ settings: { recovery: true }, dir: path.join(f.root, 'stream-runtime'), pendingDir: f.pendingDir, logger, historyQueue: f.queue });
    const host = createGroupStreamHost({ entries: { message: true }, getWindow: () => null, subscriptions: runtime.observe(createStreamSubscriptions()), logger });
    const stream = host.open('message', () => {});
    stream.send({ type: 'agent_thinking', messageId: 'r1', context: { groupId: 'g1', topicId: 't1', agentId: 'a1', isGroupMessage: true } });
    stream.push('前半');
    await pause(50);
    const { open } = fsp;
    t.after(() => { fsp.open = open; });
    f.disk.blocked = true;
    fsp.open = async (...args) => (String(args[0]).startsWith(f.pendingDir) ? refuse('ENOSPC') : open(...args));
    stream.push('后半');
    stream.saving({ id: 'r1', role: 'assistant', agentId: 'a1', content: '前半后半', timestamp: 2 });
    stream.close();
    await waitFor(() => f.queue.merging.get(f.file));
    f.disk.blocked = false;
    fsp.open = open;
    f.queue.flushForQuit();
    await runtime.dispose();
    await f.queue.finishForQuit();
    assert.deepEqual(await f.restarted(), ['u1', '前半后半']);
});
