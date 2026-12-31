'use strict';

const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const test = require('node:test');
const { getArchiveFence } = require('../modules/services/archiveFence');

const defer = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
};

test('archiveFence rejects overlapping withExclusiveArchive calls and releases after completion or failure', { timeout: 5000 }, async t => {
    const appDataPath = await fs.mkdtemp(path.join(os.tmpdir(), 'vchat-archive-fence-'));
    t.after(() => fs.rm(appDataPath, { recursive: true, force: true }));
    const fence = getArchiveFence(appDataPath);
    const allowArchive = defer();
    t.after(() => { allowArchive.resolve(); });

    const archive = fence.withExclusiveArchive({}, async () => {
        await allowArchive.promise;
        return 'first';
    });

    await assert.rejects(
        fence.withExclusiveArchive({}, () => assert.fail('in-flight archive')),
        { code: 'TOPIC_ARCHIVE_BUSY' }
    );

    allowArchive.resolve();
    assert.equal(await archive, 'first');

    await assert.rejects(
        fence.withExclusiveArchive({}, async () => { throw new Error('boom'); }),
        /boom/
    );
    assert.equal(await fence.withExclusiveArchive({}, () => 'done'), 'done');
});
