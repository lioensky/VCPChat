// 文件正被别的程序读着时 Windows 拒绝改名：另存、日志、授权都要稍等再试；关机时的同步路径合计有上限。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createPartialReplies } = require('../modules/services/streamRuntime/partialReplies.js');
const { createRunJournal } = require('../modules/services/streamRuntime/journal.js');
const { createGrants } = require('../modules/services/streamRuntime/grants.js');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue.js');
const { createStreamSession } = await import('../modules/chat/streamSession.js');
const quiet = { warn() {}, error() {}, log() {} };

const locked = () => Object.assign(new Error('EPERM: 正被别的程序占用'), { code: 'EPERM' });
/** 前 times 次改到 match 的改名报占用。 */
function occupy(t, target, name, match, times) {
    const real = target[name];
    const state = { refused: 0, left: times };
    target[name] = (from, to) => {
        if (match.test(to) && state.left > 0) { state.left--; state.refused++; if (name === 'renameSync') throw locked(); return Promise.reject(locked()); }
        return real.call(target, from, to);
    };
    t.after(() => { target[name] = real; });
    return state;
}
function temp(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vchat-rename-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    return root;
}

test('生成途中的另存、崩溃日志、外部授权：改名被拒几次后仍写上', async t => {
    const root = temp(t), state = occupy(t, fsp, 'rename', /\.json(l)?$/, 3);
    const session = createStreamSession({ sessionId: 'm', conversationKey: 'agent:a/topic:t' });
    session.pushChunk('已收到的部分');
    const partials = createPartialReplies({ dir: path.join(root, 'pending'), logger: { warn: (...args) => assert.fail(args.join(' ')) } });
    partials.open({ operationId: 'op', messageId: 'm', itemType: 'agent', itemId: 'a', topicId: 't', startedAt: 1, name: '甲', session, context: {} });
    await partials.stop();
    const [name] = fs.readdirSync(path.join(root, 'pending'));
    assert.match(fs.readFileSync(path.join(root, 'pending', name), 'utf8'), /已收到的部分/);
    assert.equal(state.refused, 3);

    const file = path.join(root, 'runs.jsonl');
    const journal = createRunJournal({ file, maxBytes: 200, logger: { warn: (...args) => assert.fail(args.join(' ')) } });
    state.left = 3;
    for (let i = 0; i < 8; i++) { journal.open({ operationId: `op${i}`, messageId: `m${i}`, itemType: 'agent', itemId: 'a', topicId: 't', startedAt: i }); journal.done(`op${i}`); }
    await journal.flush();
    assert.ok(fs.statSync(file).size < 400);

    state.left = 3;
    const grants = createGrants({ file: path.join(root, 'grants.json'), logger: quiet });
    const { token } = await grants.create({ name: '程序' });
    const again = createGrants({ file: path.join(root, 'grants.json'), logger: quiet });
    await again.load();
    assert.ok(again.verify(token));
    assert.equal(state.refused, 9);
});

test('关机时另存没写上的回复：短暂占用等得过去；一直占用时几个话题合计也不超时', async t => {
    for (const times of [3, Infinity]) {
        const root = temp(t), userDataDir = path.join(root, 'UserData');
        const queue = new HistoryMutationQueue({ userDataDir, logger: quiet });
        const topics = ['t1', 't2', 't3'];
        for (const topic of topics) {
            const file = path.join(userDataDir, 'a', 'topics', topic, 'history.json');
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, '[]');
        }
        queue.beginQuit(topics.map(topicId => ({ scope: { itemId: 'a', itemType: 'agent', topicId }, message: { id: `r-${topicId}`, role: 'assistant', content: '半句', timestamp: 1 } })));
        const fsExtra = require('fs-extra');
        const history = occupy(t, fsExtra, 'renameSync', /history\.json$/, Infinity); // 历史一直被占
        const real = fs.renameSync, state = { refused: 0 };
        fs.renameSync = (from, to) => { if (/UserData\.pending/.test(to) && state.refused < times) { state.refused++; throw locked(); } return real(from, to); };
        try {
            const at = Date.now();
            queue.flushForQuit({ retryMs: 500 });
            assert.ok(Date.now() - at < 1200, `用了 ${Date.now() - at} 毫秒`);
            const saved = fs.existsSync(`${userDataDir}.pending`) ? fs.readdirSync(`${userDataDir}.pending`) : [];
            assert.equal(saved.filter(name => name.endsWith('.json')).length, times === 3 ? 3 : 0);
            assert.deepEqual(saved.filter(name => name.endsWith('.tmp')), [], '不留临时文件');
            assert.ok(history.refused);
        } finally { fs.renameSync = real; }
    }
});
