'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('fs-extra');
const os = require('node:os');
const path = require('node:path');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
const { createCoreHistoryWriter, createQueuedMessageSource, planHistoryEdit } = require('../modules/services/coreHistoryWriter');
const { createChatCoreHost } = require('../modules/services/chatCoreHost');

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const m = (id, content = id) => ({ id, role: 'user', content });

/** 假的聊天核心：按约定执行 history / waiting，文件格式与版本算法同 Rust 一侧。 */
function fakeCore(root) {
    const commands = [];
    const held = []; // 排队中、待退回的消息
    const core = {
        commands,
        held,
        replying: null, // { id, answers, sent }
        before: null, // 命令执行前的钩子：模拟核心在主进程读与写之间写了文件
        file: topic => path.join(root, topic.ownerId, 'topics', topic.topicId, 'history.json'),
        async write(topic, messages) {
            const body = messages.length ? `[\n  ${messages.map(item => JSON.stringify(item)).join(',\n  ')}\n]\n` : '[]\n';
            await fs.writeFile(core.file(topic), body);
            return sha(Buffer.from(body));
        },
        async command(name, body) {
            commands.push([name, structuredClone(body)]);
            const refuse = (code, error) => ({ success: false, code, error });
            if (name === 'waiting') {
                const only = body.topic;
                return { success: true, ok: true, waiting: held.filter(entry => !only || entry.topic.topicId === only.topicId) };
            }
            if (name !== 'history') return refuse('UNKNOWN', name);
            await core.before?.(body);
            const { topic, expect, replace, upsert = [], after, remove = [] } = body;
            const reply = core.replying;
            if (reply) {
                if (replace && reply.sent) return refuse('CONFLICT', '话题正在回复，请先停止');
                if (remove.some(id => id === reply.id || id === reply.answers) || upsert.some(item => item.id === reply.id)) {
                    return refuse('CONFLICT', '这条消息正在回复中，请先停止');
                }
            }
            const rest = [];
            for (const message of upsert) {
                const entry = held.find(item => item.topic.topicId === topic.topicId && item.message.id === message.id);
                if (entry) entry.message = message; else rest.push(message);
            }
            let bytes;
            try { bytes = await fs.readFile(core.file(topic)); }
            catch { return refuse('NOT_FOUND', '话题已删除'); }
            if (expect && expect !== sha(bytes)) return refuse('CONFLICT', '历史已被其他操作修改，请刷新后重试');
            let messages = JSON.parse(bytes.toString('utf8'));
            const original = JSON.stringify(messages);
            if (replace) messages = [...replace];
            messages = messages.filter(item => !remove.includes(item.id));
            let anchor = after;
            for (const message of rest) {
                const at = messages.findIndex(item => item.id === message.id);
                if (at >= 0) { messages[at] = message; continue; }
                const position = anchor ? messages.findIndex(item => item.id === anchor) : -1;
                messages.splice(position >= 0 ? position + 1 : messages.length, 0, message);
                anchor = message.id;
            }
            // 没有改动就不重写：格式与字节都保持原样
            if (JSON.stringify(messages) === original) return { success: true, ok: true, revision: sha(bytes) };
            return { success: true, ok: true, revision: await core.write(topic, messages) };
        },
    };
    return core;
}

async function fixture(t, initial = [m('a'), m('b'), m('c')]) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-core-history-'));
    const core = fakeCore(root);
    const written = [];
    const signals = [];
    const queue = new HistoryMutationQueue({
        userDataDir: root,
        core: createCoreHistoryWriter({ command: (name, body) => core.command(name, body) }),
        fileWatcher: { signalInternalSave: () => signals.push(core.commands.length) },
        onHistoryWritten: event => written.push(event),
        logger: { warn() {} },
    });
    const scope = { itemId: 'agent-a', itemType: 'agent', topicId: 'topic-a' };
    const topic = { ownerType: 'agent', ownerId: 'agent-a', topicId: 'topic-a' };
    await fs.ensureDir(path.dirname(core.file(topic)));
    await fs.writeJson(core.file(topic), initial, { spaces: 2 }); // 旧格式的文件：版本按字节算，与格式无关
    t.after(async () => { await queue.dispose(); await fs.remove(root); });
    const read = () => fs.readJson(core.file(topic));
    const edits = () => core.commands.filter(([name]) => name === 'history').map(([, body]) => body);
    return { root, core, queue, scope, topic, read, edits, written, signals };
}

test('计划：改一条、删几条、中间插一段都按标识表达；表达不了的整体替换', () => {
    const current = [m('a'), m('b'), m('c')];
    assert.equal(planHistoryEdit(current, structuredClone(current)), null);
    assert.deepEqual(planHistoryEdit(current, [m('a'), m('b', '改'), m('c')]), { upsert: [m('b', '改')] });
    assert.deepEqual(planHistoryEdit(current, [m('b')]), { remove: ['a', 'c'] });
    assert.deepEqual(planHistoryEdit(current, [m('a'), m('x'), m('y'), m('b'), m('c', '改')]),
        { upsert: [m('c', '改'), m('x'), m('y')], after: 'a' });
    assert.deepEqual(planHistoryEdit(current, [m('a'), m('b'), m('c'), m('d')]), { upsert: [m('d')], after: 'c' });
    assert.deepEqual(planHistoryEdit(current, [m('x')]), { remove: ['a', 'b', 'c'], upsert: [m('x')] });
    assert.deepEqual(planHistoryEdit([], [m('x'), m('y')]), { upsert: [m('x'), m('y')] });
    // 调了次序、最前面插入、两段新消息、没有标识：整体替换
    for (const next of [
        [m('b'), m('a'), m('c')],
        [m('x'), m('a'), m('b'), m('c')],
        [m('a'), m('x'), m('b'), m('y'), m('c')],
        [m('a'), { role: 'user', content: '无标识' }],
        [m('a'), m('a')],
    ]) assert.deepEqual(planHistoryEdit(current, next), { replace: next });
});

test('窗口的编辑经 save-chat-history 的写法（带基线的整份目标）化成带版本的按标识命令', async t => {
    const h = await fixture(t);
    const baseline = await h.read();
    const revision = sha(await fs.readFile(h.core.file(h.topic)));
    const next = [m('a'), m('b', '改过'), m('c')];
    const result = await h.queue.replace(h.scope, next, { requireExisting: true, expectedHistory: baseline });
    assert.equal(result.success, true);
    assert.deepEqual(h.edits(), [{ topic: h.topic, expect: revision, upsert: [m('b', '改过')] }]);
    assert.deepEqual(await h.read(), next);
    assert.deepEqual(h.signals, [], '核心保存不再通过监听器时间窗猜测来源');
    assert.deepEqual(h.written.map(event => event.history), [next], '写入钩子拿到写后的历史');
    // 没有改动：不发修改
    await h.queue.replace(h.scope, next, { requireExisting: true, expectedHistory: next });
    assert.equal(h.edits().length, 1);
});

test('基线与文件不符时报 HISTORY_CONFLICT，不向核心发命令', async t => {
    const h = await fixture(t);
    await assert.rejects(
        h.queue.replace(h.scope, [m('a')], { requireExisting: true, expectedHistory: [m('a'), m('b')] }),
        error => error.code === 'HISTORY_CONFLICT');
    assert.equal(h.core.commands.length, 0);
    assert.equal((await h.read()).length, 3);
});

test('压缩提交：主进程核对之后、写入之前核心写了文件，命令因版本不符被拒，核心写的内容还在', async t => {
    const h = await fixture(t);
    const baseline = await h.read();
    const checkpoint = { id: 'checkpoint', role: 'system', content: '摘要' };
    h.core.before = async () => {
        h.core.before = null;
        await h.core.write(h.topic, [...baseline, m('reply', '核心刚存下的回复')]);
    };
    await assert.rejects(
        h.queue.replace(h.scope, [m('a'), m('b'), checkpoint, m('c')], { requireExisting: true, expectedHistory: baseline }),
        error => error.code === 'HISTORY_CONFLICT' && /历史已被其他操作修改/.test(error.message));
    assert.deepEqual((await h.read()).map(item => item.id), ['a', 'b', 'c', 'reply']);
    assert.equal(h.written.length, 0);
    // 重新读到最新历史后再提交：摘要插在原位，回复仍在
    const latest = await h.read();
    await h.queue.replace(h.scope, [m('a'), m('b'), checkpoint, ...latest.slice(2)], { requireExisting: true, expectedHistory: latest });
    assert.deepEqual((await h.read()).map(item => item.id), ['a', 'b', 'checkpoint', 'c', 'reply']);
    assert.deepEqual(h.edits().at(-1).after, 'b');
});

test('主进程的 mutate 在最新历史上重算：其间核心追加的消息不丢', async t => {
    const h = await fixture(t);
    let runs = 0;
    h.core.before = async () => {
        h.core.before = null;
        await h.core.write(h.topic, [...await h.read(), m('reply')]);
    };
    const result = await h.queue.mutate(h.scope, history => {
        runs++;
        return history.map(item => (item.id === 'b' ? { ...item, content: '改' } : item));
    }, { requireExisting: true });
    assert.equal(runs, 2);
    assert.deepEqual(result.history.map(item => item.id), ['a', 'b', 'c', 'reply']);
    assert.deepEqual(await h.read(), [m('a'), m('b', '改'), m('c'), m('reply')]);
    assert.equal(h.edits().length, 2);
    assert.notEqual(h.edits()[0].expect, h.edits()[1].expect);
});

test('回复进行中：按标识的改动照做，整体替换与动回复所回应的消息被拒且不重试', async t => {
    const h = await fixture(t);
    h.core.replying = { id: 'reply-1', answers: 'c', sent: true };
    await h.queue.mutate(h.scope, history => history.filter(item => item.id !== 'a'));
    assert.deepEqual((await h.read()).map(item => item.id), ['b', 'c']);
    await assert.rejects(h.queue.mutate(h.scope, history => history.filter(item => item.id !== 'c')),
        error => error.code === 'HISTORY_CONFLICT' && /请先停止/.test(error.message));
    await assert.rejects(h.queue.replace(h.scope, [m('c'), m('b')]),
        error => error.code === 'HISTORY_CONFLICT' && /请先停止/.test(error.message));
    assert.equal(h.edits().length, 3, '版本没变的拒绝不重试');
    assert.deepEqual((await h.read()).map(item => item.id), ['b', 'c']);
});

test('话题已删除：HISTORY_DELETED，不重建目录', async t => {
    const h = await fixture(t);
    await fs.remove(path.dirname(h.core.file(h.topic)));
    for (const run of [
        () => h.queue.replace(h.scope, [m('a')], { requireExisting: true }),
        () => h.queue.mutate(h.scope, history => history, { requireExisting: true }),
    ]) await assert.rejects(run(), error => error.message === 'HISTORY_DELETED');
    assert.equal(await fs.pathExists(path.dirname(h.core.file(h.topic))), false);
    assert.equal(h.core.commands.length, 0);
});

test('分界：写入第一份历史仍由队列写文件，不经核心；群聊话题、辅助对话的子话题有了历史文件之后归核心', async t => {
    const h = await fixture(t);
    const group = { itemId: 'group-a', itemType: 'group', topicId: 'topic-g' };
    await h.queue.replace(group, [m('g1')]);
    assert.equal(h.core.commands.length, 0, '第一份历史');
    await h.queue.mutate(group, history => [...history, m('g2')]);
    assert.deepEqual(h.edits().map(edit => [edit.topic, edit.upsert.map(item => item.id)]),
        [[{ ownerType: 'group', ownerId: 'group-a', topicId: 'topic-g' }, ['g2']]]);
    h.core.commands.length = 0;
    const side = { itemId: 'agent-a', itemType: 'agent', topicId: 'sidechat_1_abc' };
    await fs.ensureDir(path.join(h.root, 'agent-a', 'topics', side.topicId));
    await h.queue.replace(side, []);
    const fresh = { itemId: 'agent-a', itemType: 'agent', topicId: 'topic-new' };
    await h.queue.replace(fresh, []);
    assert.equal(h.core.commands.length, 0);
    assert.deepEqual((await h.queue.read(group)).map(item => item.id), ['g1', 'g2']);
    await h.queue.mutate(side, history => [...history, m('s1')]);
    assert.deepEqual(h.edits(), [{
        topic: { ownerType: 'agent', ownerId: 'agent-a', topicId: 'sidechat_1_abc' },
        expect: sha(Buffer.from('[]\n')), upsert: [m('s1')],
    }]);
    assert.deepEqual((await h.queue.read(side)).map(item => item.id), ['s1']);
    h.core.commands.length = 0;
    // 新话题有了第一份历史之后，再写就归核心
    await h.queue.replace(fresh, [m('first')]);
    assert.deepEqual(h.edits(), [{
        topic: { ownerType: 'agent', ownerId: 'agent-a', topicId: 'topic-new' },
        expect: sha(Buffer.from('[]\n')), upsert: [m('first')],
    }]);
});

test('排队中、待退回的消息改附件：用 waiting 找到，upsert 写回，不进历史', async t => {
    const h = await fixture(t);
    const file = (hash, extra = {}) => ({ name: `${hash}.txt`, hash, ...extra });
    h.core.held.push(
        { topic: h.topic, id: 'e1', state: 'queued', message: { ...m('q1'), attachments: [file('old'), file('keep')] } },
        { topic: h.topic, id: 'e2', state: 'returned', message: { ...m('r1'), attachments: [file('old', { isLiveReference: true }), file('old')] } },
        { topic: { ...h.topic, topicId: 'topic-b' }, id: 'e3', state: 'queued', message: { ...m('q2'), attachments: [file('old')] } },
    );
    await fs.outputFile(h.core.file({ ...h.topic, topicId: 'topic-b' }), '[]\n');
    const writer = createCoreHistoryWriter({ command: (name, body) => h.core.command(name, body) });
    const before = await fs.readFile(h.core.file(h.topic));

    const single = await writer.mutateQueuedMessageAttachments({
        mode: 'single', target: { scope: h.scope, messageId: 'q1' },
        mapAttachment: (attachment, at) => (at === 1 ? file('new') : attachment),
    });
    assert.deepEqual(single, { updatedEntries: 1, updatedAttachments: 1, touchedScopes: [h.scope] });
    assert.deepEqual(h.core.commands.map(([name, body]) => [name, body.topic?.topicId]), [['waiting', 'topic-a'], ['history', 'topic-a']]);
    assert.deepEqual(h.core.held[0].message.attachments, [file('old'), file('new')]);

    const groupTopic = { ownerType: 'group', ownerId: 'g', topicId: 't' };
    await fs.outputFile(h.core.file(groupTopic), '[]\n');
    h.core.held.push({ topic: groupTopic, id: 'e4', state: 'queued', message: { ...m('gq'), attachments: [file('old'), file('old')] } });
    const source = createQueuedMessageSource({ core: writer });
    const cascade = await source.mutateQueuedMessageAttachments({ mode: 'cascade', oldHash: 'OLD', mapAttachment: () => file('new') });
    assert.equal(cascade.updatedEntries, 4);
    assert.equal(cascade.updatedAttachments, 5);
    assert.equal(cascade.touchedScopes.length, 3);
    assert.deepEqual(h.core.held.map(entry => entry.message.attachments.map(item => item.hash)),
        [['new', 'new'], ['old', 'new'], ['new'], ['new', 'new']], '实时引用不跟着改');
    assert.deepEqual((await source.snapshot()).map(entry => [entry.scope.itemType, entry.scope.topicId, entry.message.id]),
        [['agent', 'topic-a', 'q1'], ['agent', 'topic-a', 'r1'], ['agent', 'topic-b', 'q2'], ['group', 't', 'gq']]);
    assert.deepEqual(await fs.readFile(h.core.file(h.topic)), before, '历史文件没有动');

    // 群聊话题的排队同样问核心
    await writer.mutateQueuedMessageAttachments({ mode: 'single', target: { scope: { itemType: 'group', itemId: 'g', topicId: 't' }, messageId: 'gq' }, mapAttachment: () => file('x') });
    assert.deepEqual(h.core.commands.at(-1)[1].topic, groupTopic);
    assert.deepEqual(h.core.held[3].message.attachments.map(item => item.hash), ['x', 'new']);
});

test('主窗口可以发 history 与 waiting 命令，失败带着核心的错误码', async t => {
    const handlers = new Map();
    const contents = { send() {}, isDestroyed: () => false };
    const calls = [];
    const client = {
        async chat(name, body) {
            calls.push([name, body]);
            if (body?.expect === 'stale') throw Object.assign(new Error('历史已被其他操作修改，请刷新后重试'), { code: 'CONFLICT' });
            return name === 'waiting' ? { ok: true, waiting: [] } : { ok: true, revision: 'r1' };
        },
        async *chatHostFrames({ signal }) { await new Promise(resolve => signal.addEventListener('abort', resolve)); },
    };
    const host = createChatCoreHost({
        ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
        getService: () => ({ client, lifecycle: { handshake: {}, start: async () => true } }),
        getWindow: () => ({ webContents: contents }),
        hooks: { emit() {} },
        logger: { warn() {}, error() {} },
    });
    t.after(() => host.stop());
    const invoke = (...args) => handlers.get('chat-core:command')({ sender: contents }, ...args);
    const topic = { ownerType: 'agent', ownerId: 'a', topicId: 't' };
    assert.deepEqual(await invoke('history', { topic, remove: ['x'] }), { success: true, ok: true, revision: 'r1' });
    assert.deepEqual(await invoke('waiting', { topic }), { success: true, ok: true, waiting: [] });
    assert.deepEqual(await invoke('history', { topic, expect: 'stale', remove: ['x'] }),
        { success: false, error: '历史已被其他操作修改，请刷新后重试', code: 'CONFLICT' });
    assert.deepEqual(await invoke('prepared', {}), { success: false, error: '未知命令' });
    assert.equal(calls.length, 3);
});

test('UpdateHistory retries on append but never retargets another assistant message', async t => {
    const { PluginAgentOperationService } = require('../modules/services/pluginAgentOperationService');
    const a = { id: 'a', role: 'assistant', content: 'old' };
    const b = { ...a, id: 'b' };
    const h = await fixture(t, [m('user','old'), a, b]);
    const service = new PluginAgentOperationService({ agentDir: h.root, userDataDir: h.root, agentConfigManager: {}, historyMutationQueue: h.queue });
    const run = (topicId = h.topic.topicId) => service.updateAssistantHistory(h.core.file(h.topic), { agentId: h.topic.ownerId, topicId }, s => s === 'old' ? 'new' : null);
    await assert.rejects(run('other'), /当前话题/);
    h.core.before = async () => { h.core.before = null; await h.core.write(h.topic, [...await h.read(), m('later')]); };
    await run();
    assert.deepEqual((await h.read()).map(x=>x.content), ['old','new','old','later']);
    assert.equal(h.edits().length, 2);
    await h.core.write(h.topic, [a,b]);
    h.core.before = async () => { h.core.before = null; await h.core.write(h.topic, [b]); };
    await assert.rejects(run(), /目标消息已变化/);
    assert.deepEqual(await h.read(), [b]);
});
