'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const { once } = require('node:events');
const test = require('node:test');
const express = require('express');
const { registerRoutes } = require('../VCPDistributedServer/Plugin/VCPMobileSync/transport/routes');
const { getArchiveFence } = require('../VCPDistributedServer/Plugin/VCPMobileSync/sync/archiveFence');

const defer = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
};

test('HTTP push holds its archive fence until the operation settles, not until the socket closes', { timeout: 5000 }, async t => {
    const appDataPath = await fs.mkdtemp(path.join(os.tmpdir(), 'vchat-archive-fence-'));
    t.after(() => fs.rm(appDataPath, { recursive: true, force: true }));
    const app = express();
    const entered = defer();
    const release = defer();
    const disconnected = defer();
    const settled = defer();
    registerRoutes(app, { appDataPath, syncToken: 'fixture', centralSync: {
        async pushMessagesStreamRaw(_req, res) {
            res.once('close', disconnected.resolve);
            entered.resolve();
            await release.promise;
            settled.resolve();
        },
    } });
    const server = app.listen(0, '127.0.0.1');
    t.after(() => { release.resolve(); server.closeAllConnections(); server.close(); });
    await once(server, 'listening');
    const fence = getArchiveFence(appDataPath);
    const allow = defer();
    t.after(() => allow.resolve());
    const archive = fence.withExclusiveArchive({}, async () => { await allow.promise; });
    const request = http.request({ host: '127.0.0.1', port: server.address().port,
        path: '/api/mobile-sync/messages/push', method: 'POST', headers: { authorization: 'Bearer fixture' } });
    request.on('error', () => {});
    request.on('response', res => { res.resume(); assert.fail(`unexpected HTTP ${res.statusCode}`); });
    request.end('{}\n');
    let hadEntered = false;
    void entered.promise.then(() => { hadEntered = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(hadEntered, false);
    allow.resolve();
    await archive;
    await entered.promise;
    await assert.rejects(fence.withExclusiveArchive({}, () => assert.fail('in-flight push')), { code: 'TOPIC_ARCHIVE_SYNC_BUSY' });
    request.destroy();
    await disconnected.promise;
    await assert.rejects(fence.withExclusiveArchive({}, () => assert.fail('closed socket still writing')), { code: 'TOPIC_ARCHIVE_SYNC_BUSY' });
    release.resolve();
    await settled.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(await fence.withExclusiveArchive({}, () => 'done'), 'done');
});
