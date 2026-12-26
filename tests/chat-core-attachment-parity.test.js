'use strict';

// 桌面端存附件（fileManager.storeFile）的结果须与用例文件一致；核心的上传接口在 cargo 测试里对同一份用例
// 做同样的核对（rust_chat_data_service/src/core/tests/attachments.rs），两边因此存出一样的文件与附件对象。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fixture = require('../rust_chat_data_service/tests/fixtures/attachment-parity.json');

test('storeFile 存出的文件与附件对象和用例一致', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'attachment-parity-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const log = console.log;
    console.log = () => {};
    t.after(() => { console.log = log; });
    const fileManager = require('../modules/fileManager');
    fileManager.initializeFileManager(root, root);
    const store = path.join(root, 'attachments');

    for (const item of fixture.cases) {
        const bytes = Buffer.from(item.bytesBase64, 'base64');
        const stored = await fileManager.storeFile(bytes, item.name, 'agent', 'topic', item.typeHint || undefined);
        const { id, internalFileName, type, size, hash } = stored;
        assert.deepEqual({ id, internalFileName, type, size, hash }, item.expect, item.name);
        assert.deepEqual(Object.keys(stored), fixture.keys, item.name);
        assert.equal(stored.name, item.name);
        assert.equal(stored.internalPath, `file://${path.join(store, internalFileName)}`);
        assert.deepEqual(fs.readFileSync(path.join(store, internalFileName)), bytes);
        assert.equal(stored.extractedText, item.desktopExtractedText, item.name);
        assert.equal(stored.imageFrames, null);
    }
    // 库里只有“哈希 + 扩展名”的文件，同样的内容不存第二份。
    const names = new Set(fixture.cases.map(item => item.expect.internalFileName.toLowerCase()));
    assert.deepEqual(new Set(fs.readdirSync(store).map(name => name.toLowerCase())), names);
});
