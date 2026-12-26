import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createComposerDraftStore } = require('../modules/services/composerDraftStore.js');

function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-composer-drafts-'));
}

test('composerDraftStore writes on exit and keeps the file after takePersisted (a kill after startup must not lose drafts)', () => {
    const dir = makeTempDir();
    try {
        const attachmentFile = path.join(dir, 'sample.png');
        fs.writeFileSync(attachmentFile, 'png-bytes');

        const store = createComposerDraftStore({ appDataRoot: dir });
        assert.equal(fs.existsSync(store.filePath), false);

        // Empty store does not touch disk on exit.
        const emptyExit = store.persistOnExitSync();
        assert.equal(emptyExit.wrote, false);
        assert.equal(fs.existsSync(store.filePath), false);

        // Runtime setSnapshot keeps drafts in RAM without writing disk.
        store.setSnapshot({
            'agent:nova:topic_1': {
                text: 'Topic 1 draft',
                attachments: [
                    {
                        originalName: 'sample.png',
                        localPath: pathToFileURL(attachmentFile).href,
                        file: { name: 'sample.png', type: 'image/png', size: 9 },
                        _fileManagerData: { filePath: attachmentFile },
                    },
                    {
                        originalName: 'missing.png',
                        localPath: pathToFileURL(path.join(dir, 'missing.png')).href,
                        file: { name: 'missing.png', type: 'image/png', size: 5 },
                        _fileManagerData: { filePath: path.join(dir, 'missing.png') },
                    },
                ],
            },
            'agent:nova:topic_empty': { text: '   ', attachments: [] },
            'invalid:key': { text: 'ignored', attachments: [] },
        });
        assert.equal(fs.existsSync(store.filePath), false, 'runtime sync must not write to disk');

        // Persist once on exit.
        const exitWrite = store.persistOnExitSync();
        assert.equal(exitWrite.wrote, true);
        assert.equal(exitWrite.count, 1);
        assert.equal(fs.existsSync(store.filePath), true);

        // Fresh store takes persisted drafts and drops missing attachments; the file stays until the drafts change.
        const nextStore = createComposerDraftStore({ appDataRoot: dir });
        const taken = nextStore.takePersisted();
        assert.equal(taken.success, true);
        assert.equal(fs.existsSync(store.filePath), true, 'takePersisted must keep the file');
        assert.equal(taken.drafts['agent:nova:topic_1'].text, 'Topic 1 draft');
        assert.equal(taken.drafts['agent:nova:topic_1'].attachments.length, 1);
        assert.equal(taken.drafts['agent:nova:topic_1'].attachments[0].originalName, 'sample.png');
        assert.equal(taken.drafts['agent:nova:topic_empty'], undefined);
        assert.equal(taken.drafts['invalid:key'], undefined);

        // Clearing drafts removes file on exit and writes nothing.
        nextStore.setSnapshot({});
        const clearExit = nextStore.persistOnExitSync();
        assert.equal(clearExit.wrote, false);
        assert.equal(fs.existsSync(store.filePath), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('composerDraftStore tolerates corrupt JSON and cleans up the corrupt file', () => {
    const dir = makeTempDir();
    try {
        const store = createComposerDraftStore({ appDataRoot: dir });
        fs.writeFileSync(store.filePath, '{corrupt json', 'utf8');
        const taken = store.takePersisted();
        assert.equal(taken.success, true);
        assert.deepEqual(taken.drafts, {});
        assert.equal(fs.existsSync(store.filePath), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('composerDraftStore does not clobber unread persisted drafts if process exits before hydration', () => {
    const dir = makeTempDir();
    try {
        const store = createComposerDraftStore({ appDataRoot: dir });
        fs.writeFileSync(store.filePath, JSON.stringify({
            version: 1,
            drafts: { 'agent:nova:topic_1': { text: 'Unread draft', attachments: [] } },
        }), 'utf8');

        const earlyExit = store.persistOnExitSync();
        assert.equal(earlyExit.skipped, true);
        assert.equal(fs.existsSync(store.filePath), true);

        const taken = store.takePersisted();
        assert.equal(taken.drafts['agent:nova:topic_1'].text, 'Unread draft');
        assert.equal(fs.existsSync(store.filePath), true);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('composerDraftStore preserves in-memory drafts across renderer reload when no disk file exists', () => {
    const dir = makeTempDir();
    try {
        const attachmentFile = path.join(dir, 'live.ts');
        fs.writeFileSync(attachmentFile, 'export const ok = true;');
        const store = createComposerDraftStore({ appDataRoot: dir });
        store.setSnapshot({
            'agent:nova:topic_reload': {
                text: 'Reload survives',
                attachments: [
                    {
                        originalName: 'live.ts',
                        localPath: pathToFileURL(attachmentFile).href,
                        isLiveReference: true,
                        file: { name: 'live.ts', type: 'text/plain', size: 23 },
                        _fileManagerData: { filePath: attachmentFile, isLiveReference: true },
                    },
                ],
            },
        });
        assert.equal(fs.existsSync(store.filePath), false);

        const reloaded = store.takePersisted();
        assert.equal(reloaded.drafts['agent:nova:topic_reload'].text, 'Reload survives');
        assert.equal(reloaded.drafts['agent:nova:topic_reload'].attachments[0].isLiveReference, true);
        assert.equal(fs.existsSync(store.filePath), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

const readDrafts = filePath => JSON.parse(fs.readFileSync(filePath, 'utf8')).drafts;

test('save 等草稿写到磁盘才完成：此后程序被强行结束（不走退出流程），新进程仍取得回这份草稿', async () => {
    const dir = makeTempDir();
    try {
        const store = createComposerDraftStore({ appDataRoot: dir });
        store.takePersisted();
        const result = await store.save({ 'agent:nova:topic_1': { text: '被退回的提问', attachments: [] } });
        assert.deepEqual(result, { success: true });
        assert.equal(readDrafts(store.filePath)['agent:nova:topic_1'].text, '被退回的提问');

        // 没有调用 persistOnExitSync：等同被强行结束
        const next = createComposerDraftStore({ appDataRoot: dir });
        assert.equal(next.takePersisted().drafts['agent:nova:topic_1'].text, '被退回的提问');
        // 取走之后再被强行结束一次，仍在
        const third = createComposerDraftStore({ appDataRoot: dir });
        assert.equal(third.takePersisted().drafts['agent:nova:topic_1'].text, '被退回的提问');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('平时的改动随后也落盘：发出去的草稿不会在强行结束后重新冒出来；写不成时 save 拒绝', async () => {
    const dir = makeTempDir();
    try {
        const store = createComposerDraftStore({ appDataRoot: dir, persistDebounceMs: 5 });
        store.takePersisted();
        await store.save({ 'agent:nova:topic_1': { text: '草稿', attachments: [] } });
        store.applyPatch({ 'agent:nova:topic_1': null }); // 发送后清空
        store.applyPatch({ 'agent:nova:topic_2': { text: '另一条', attachments: [] } });
        await new Promise(resolve => setTimeout(resolve, 40));
        await store.flush();
        assert.deepEqual(Object.keys(readDrafts(store.filePath)), ['agent:nova:topic_2']);

        store.applyPatch({ 'agent:nova:topic_2': null });
        await store.flush();
        assert.equal(fs.existsSync(store.filePath), false, '没有草稿时不留文件');

        // 窗口刷新时内存里的比文件新：不再读文件
        store.applyPatch({ 'agent:nova:topic_3': { text: '刚写的', attachments: [] } });
        assert.equal(store.takePersisted().drafts['agent:nova:topic_3'].text, '刚写的');

        // 退出流程被取消（确认框里选了不退出）之后，落盘照常进行
        store.persistOnExitSync();
        await store.save({ 'agent:nova:topic_4': { text: '退出取消之后', attachments: [] } });
        assert.equal(readDrafts(store.filePath)['agent:nova:topic_4'].text, '退出取消之后');

        const blocked = createComposerDraftStore({ appDataRoot: path.join(dir, 'file-not-dir') });
        fs.writeFileSync(path.join(dir, 'file-not-dir'), 'x');
        await assert.rejects(blocked.save({ 'agent:nova:topic_1': { text: '写不进去', attachments: [] } }));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
