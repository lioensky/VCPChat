import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function source(file, start, end) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    const index = text.indexOf(start);
    const stop = text.indexOf(end, index);
    assert.ok(index >= 0 && stop > index);
    return text.slice(index, stop);
}

const api = { loadSettings: async () => ({ userName: ' 莱恩 ' }), loadForumConfig() { assert.fail('署名不得读取论坛凭据'); } };

test('论坛默认使用全局用户名，保留显式论坛署名；不回退到登录名', async () => {
    const code = source('Forummodules/forum.js', 'async function defaultForumAuthor(', 'function prefillForumAuthor(');
    const get = (replyUsername, settingsApi) => runInNewContext(`${code}\ndefaultForumAuthor()`, { forumConfig: { username: 'Administrator', replyUsername }, api: settingsApi });
    assert.equal(await get('', api), '莱恩');
    assert.equal(await get(' 自定义 ', api), '自定义');
    assert.equal(await get('', {}), '');
});

test('工程默认使用全局用户名，保留手动保存的署名', async () => {
    const code = source('ProjectForgemodules/projectforge.js', 'async function initSignature(', '// ============================ 工程列表');
    for (const [saved, expected] of [['', '莱恩'], ['自定义', '自定义']]) {
        const input = { addEventListener() {} };
        await runInNewContext(`${code}\ninitSignature()`, { api, $: () => input, syncSignatureChip() {}, SIGNATURE_KEY: 'fixture', localStorage: { getItem: () => saved } });
        assert.equal(input.value, expected);
    }
});
