// 检索回放在主进程的转发：谁能用、发出去的是什么、失败时回给界面的是什么。后端用假的 fetch 顶替。
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { createReplayHandler, isAtlasSender, REPLAY, REPLAY_DIARIES } = require('../modules/warpedFieldAtlas/index.js');
const preload = require('../modules/warpedFieldAtlas/preloadApi.js');
const windowFile = fileURLToPath(new URL('../modules/warpedFieldAtlas/renderer/window.html', import.meta.url));
const frame = { url: pathToFileURL(path.resolve(windowFile)).href };
const win = { isDestroyed: () => false, webContents: { mainFrame: frame } };
const event = { sender: win.webContents, senderFrame: frame };
const settings = async () => ({ vcpServerUrl: 'https://localhost:6005/v1/chat/completions', vcpApiKey: 'private-key' });
const create = (query, fetchImpl, readSettings = settings) => createReplayHandler({
    query, allowed: incoming => isAtlasSender(win, incoming), readSettings, fetchImpl,
});

test('回放只接受场图窗口原页面的主框架，且只在 utility preload 里暴露', async () => {
    const forward = create(true, () => assert.fail('未授权的请求不得发出'));
    assert.equal(isAtlasSender(win, event), true);
    assert.equal((await forward({ ...event, sender: {} }, '句子', '甲')).success, false);
    assert.equal((await forward({ ...event, senderFrame: { ...frame } }, '句子', '甲')).success, false);
    assert.equal(isAtlasSender(null, event), false);
    assert.equal(isAtlasSender({ ...win, isDestroyed: () => true }, event), false);
    frame.url += '?other';
    try {
        assert.equal((await forward(event, '句子', '甲')).success, false);
    } finally {
        frame.url = pathToFileURL(windowFile).href;
    }
    for (const name of ['warpedFieldAtlasReplayDiaries', 'warpedFieldAtlasReplay']) {
        assert.deepEqual(preload.api[name].allowedRoles, ['utility']);
    }
    assert.equal(preload.api.warpedFieldAtlasReplayDiaries.channel, REPLAY_DIARIES);
    assert.equal(preload.api.warpedFieldAtlasReplay.channel, REPLAY);
});

test('只转发固定的 GET 和 POST；日记本名和查询文字只进 JSON 正文，密钥只进请求头', async () => {
    const seen = [];
    const stub = async (url, init) => {
        seen.push([String(url), init]);
        return { ok: true, json: async () => (init.method === 'GET' ? { diaries: ['甲/&'], ignored: 'secret' } : { schema: 1 }) };
    };
    assert.deepEqual(await create(false, stub)(event), { success: true, data: { diaries: ['甲/&'] } });
    assert.deepEqual(await create(true, stub)(event, ' 合成句子 ', '甲/&'), { success: true, data: { schema: 1 } });
    assert.equal(seen[0][0], 'https://localhost:6005/api/plugins/WarpedFieldAtlas/diaries');
    assert.equal(seen[0][1].method, 'GET');
    assert.equal(seen[0][1].body, undefined);
    assert.equal(seen[1][0], 'https://localhost:6005/api/plugins/WarpedFieldAtlas/replay');
    assert.equal(seen[1][1].method, 'POST');
    assert.deepEqual(JSON.parse(seen[1][1].body), { text: '合成句子', folder: '甲/&' });
    assert.equal(seen[1][1].headers.Authorization, 'Bearer private-key');
    assert.equal(seen[1][1].headers['Content-Type'], 'application/json');
    assert.equal(seen[1][1].redirect, 'error');
    assert.ok(seen[1][1].signal instanceof AbortSignal);
});

test('空的、类型不对的、过长的输入在主进程就拒绝，不发请求', async () => {
    const invalid = create(true, () => assert.fail('无效输入不得发出'));
    const cases = [['  ', '甲'], ['合成句子', {}], ['合成句子', ' '], [42, '甲'], [undefined, undefined],
        ['字'.repeat(501), '甲'], ['合成句子', '名'.repeat(201)]];
    for (const [text, folder] of cases) {
        const result = await invalid(event, text, folder);
        assert.deepEqual(result, { success: false, message: '请填写查询文字并选择日记本。' });
    }
    let sent = 0;
    const edge = create(true, async () => { sent++; return { ok: true, json: async () => ({ schema: 1 }) }; });
    assert.equal((await edge(event, '字'.repeat(500), '名'.repeat(200))).success, true);
    assert.equal(sent, 1);
});

test('后端报错、断开、地址无效：不读后端的正文，回给界面的句子里没有密钥和查询文字', async () => {
    const status = code => create(true, async () => ({ ok: false, status: code, json: () => assert.fail('失败的正文不应读取') }));
    const disconnected = create(true, async () => { throw new Error('private-key 合成句子'); });
    const badAddress = create(true, () => assert.fail('地址无效时不得发出'), async () => ({ vcpServerUrl: 'not a url', vcpApiKey: 'private-key' }));
    for (const handler of [status(500), status(404), status(504), disconnected, badAddress]) {
        const result = await handler(event, '合成句子', '甲');
        assert.equal(result.success, false);
        assert.equal(typeof result.message, 'string');
        assert.doesNotMatch(JSON.stringify(result), /private-key|合成句子/);
    }
    assert.match((await status(404)(event, '合成句子', '甲')).message, /后端未提供检索回放接口/);
    assert.deepEqual(await status(504)(event, '合成句子', '甲'), { success: false, message: '检索回放超时，请稍后重试。', code: 'REPLAY_TIMEOUT' });
    assert.equal((await status(500)(event, '合成句子', '甲')).code, undefined);
    const diaries404 = create(false, async () => ({ ok: false, status: 404 }));
    assert.match((await diaries404(event)).message, /后端未提供检索回放接口/);
});

test('后端返回的形状不对就不交给界面', async () => {
    const reply = (query, body) => create(query, async () => ({ ok: true, json: async () => body }));
    assert.equal((await reply(false, { diaries: [false] })(event)).success, false);
    assert.equal((await reply(false, { diaries: [' '] })(event)).success, false);
    assert.equal((await reply(false, {})(event)).success, false);
    assert.equal((await reply(true, { schema: 2 })(event, '合成句子', '甲')).success, false);
    const notJson = create(true, async () => ({ ok: true, json: async () => { throw new Error('bad json'); } }));
    assert.deepEqual(await notJson(event, '合成句子', '甲'), { success: false, message: '后端返回的回放数据格式不受支持。' });
});
