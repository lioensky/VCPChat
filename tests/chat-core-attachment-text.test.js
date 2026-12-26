'use strict';

// 核心组装请求时向主进程要文档附件的正文（materials 的 attachmentText）：
// 用的是附加文件时 storeFile 取正文的那一份实现，取不到时带上原因。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { gatherAll } = require('../modules/services/chatCoreMaterials');

const quiet = { warn() {}, log() {} };
const ask = needs => ({ topic: { ownerId: 'a1', topicId: 't' }, id: 'reply_1', ask: 'ask_1', needs });

test('文本附件的正文按真实文件取出，编码照 fileManager 的判断', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attachment-text-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const log = console.log;
    const error = console.error;
    console.log = () => {};
    console.error = () => {};
    t.after(() => { console.log = log; console.error = error; });
    const utf8 = path.join(dir, 'a.txt');
    const gbk = path.join(dir, 'b.txt');
    const empty = path.join(dir, 'c.txt');
    fs.writeFileSync(utf8, '第一行\nabc');
    fs.writeFileSync(gbk, require('iconv-lite').encode('中文内容，按本地编码保存的一段话。', 'gbk'));
    fs.writeFileSync(empty, '');
    const need = (file, type = 'text/plain') => ({ kind: 'attachmentText', source: `file://${file}`, type, name: path.basename(file) });

    const [first, second, third, fourth] = await gatherAll(ask([need(utf8), need(gbk, 'application/octet-stream'), need(empty), need(path.join(dir, '没有.txt'))]), { logger: quiet });
    assert.deepEqual(first, { text: '第一行\nabc', imageFrames: null, pdfMeta: null });
    assert.equal(second.text, '中文内容，按本地编码保存的一段话。');
    for (const failed of [third, fourth]) {
        assert.equal(failed.text, null);
        assert.equal(failed.imageFrames, null);
        assert.match(failed.error, /未能取出正文/);
    }
});

test('PDF 的页面图像与元数据原样带回；取材出错时给出原因，不让整次请求失败', async () => {
    const sources = {
        text: async (source, type, name) => {
            assert.deepEqual([type, name], ['application/pdf', source.endsWith('scan.pdf') ? 'scan.pdf' : 'bad.pdf']);
            if (name === 'bad.pdf') throw new Error('PDF 已损坏');
            return { text: null, imageFrames: ['QQ==', 'Qg=='], pdfMeta: { totalPages: 2 } };
        },
    };
    const need = name => ({ kind: 'attachmentText', source: `file:///s/${name}`, type: 'application/pdf', name });
    const [scan, bad] = await gatherAll(ask([need('scan.pdf'), need('bad.pdf')]), { sources, logger: quiet });
    assert.deepEqual(scan, { text: null, imageFrames: ['QQ==', 'Qg=='], pdfMeta: { totalPages: 2 } });
    assert.deepEqual(bad, { text: null, imageFrames: null, pdfMeta: { error: 'PDF 已损坏' }, error: 'PDF 已损坏' });
});
