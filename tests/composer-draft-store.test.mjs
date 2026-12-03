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

test('composerDraftStore keeps runtime in memory, writes once on exit, and deletes file after takePersisted', () => {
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

        // Fresh store takes persisted drafts, drops missing attachments, and immediately deletes the file.
        const nextStore = createComposerDraftStore({ appDataRoot: dir });
        const taken = nextStore.takePersisted();
        assert.equal(taken.success, true);
        assert.equal(fs.existsSync(store.filePath), false, 'takePersisted must delete file immediately');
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
        assert.equal(fs.existsSync(store.filePath), false);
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
