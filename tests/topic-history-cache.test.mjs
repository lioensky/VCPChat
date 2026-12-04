import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createTopicHistoryCache } = require('../modules/services/topicHistoryCache.js');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue.js');

function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-topic-cache-'));
}

test('topicHistoryCache caches up to 10 topics via LRU, skips redundant disk reads, and invalidates on file change', async () => {
    const dir = makeTempDir();
    try {
        let diskReads = 0;
        const files = [];
        for (let i = 0; i < 12; i++) {
            const fp = path.join(dir, `topic_${i}.json`);
            fs.writeFileSync(fp, JSON.stringify([{ id: `m_${i}`, content: `Topic ${i}` }]), 'utf8');
            files.push(fp);
        }

        const cache = createTopicHistoryCache({
            maxEntries: 10,
            readJsonFn: async (fp) => {
                diskReads += 1;
                return JSON.parse(fs.readFileSync(fp, 'utf8'));
            },
        });

        // Read first 10 topics (0..9) -> 10 misses
        for (let i = 0; i < 10; i++) {
            const h = await cache.read(files[i]);
            assert.equal(h[0].id, `m_${i}`);
        }
        assert.equal(diskReads, 10);
        assert.equal(cache.getStats().entries, 10);

        // Touch topic_0 so topic_1 becomes the least-recently-used entry
        const hit0 = await cache.read(files[0]);
        assert.equal(hit0[0].id, 'm_0');
        assert.equal(diskReads, 10, 'cached hit must not re-read disk');

        // Read topic_10 -> should evict topic_1 (not topic_0)
        await cache.read(files[10]);
        assert.equal(diskReads, 11);
        assert.equal(cache.getStats().entries, 10);
        assert.equal(cache.getStats().evictions, 1);

        // topic_0 is still cached (no disk read)
        await cache.read(files[0]);
        assert.equal(diskReads, 11);

        // topic_1 was evicted -> re-reading hits disk
        await cache.read(files[1]);
        assert.equal(diskReads, 12);

        // Modifying topic_0 on disk automatically busts cache via (mtimeMs, size)
        fs.writeFileSync(files[0], JSON.stringify([{ id: 'm_0_updated', content: 'Updated content!' }]), 'utf8');
        const updated = await cache.read(files[0]);
        assert.equal(updated[0].id, 'm_0_updated');
        assert.equal(diskReads, 13);

        // clone: true protects cached array from caller mutations
        const cloned = await cache.read(files[0], { clone: true });
        cloned.push({ id: 'mutated' });
        const untouched = await cache.read(files[0]);
        assert.equal(untouched.length, 1);

        // ENOENT clears entry and returns []
        fs.unlinkSync(files[0]);
        assert.deepEqual(await cache.read(files[0]), []);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('HistoryMutationQueue readCached stays coherent across mutate, replace, and runOwner deletion', async () => {
    const dir = makeTempDir();
    try {
        const queue = new HistoryMutationQueue({ userDataDir: dir });
        const desc = { itemId: 'agent_a', itemType: 'agent', topicId: 'topic_1' };

        await queue.replace(desc, [{ id: '1', role: 'user', content: 'hi' }]);
        const firstRead = await queue.readCached(desc);
        assert.equal(firstRead.length, 1);
        assert.equal(queue.topicHistoryCache.getStats().misses, 1);

        // Second read hits cache
        const secondRead = await queue.readCached(desc);
        assert.equal(secondRead.length, 1);
        assert.equal(queue.topicHistoryCache.getStats().hits, 1);

        // Mutate invalidates cache cleanly
        await queue.mutate(desc, h => [...h, { id: '2', role: 'assistant', content: 'hello' }]);
        const afterMutate = await queue.readCached(desc);
        assert.equal(afterMutate.length, 2);

        // Explicit single-topic invalidation frees LRU slot immediately
        assert.equal(queue.invalidateCache(desc), 1);
        assert.equal(queue.topicHistoryCache.getStats().entries, 0);
        await queue.readCached(desc);
        assert.equal(queue.topicHistoryCache.getStats().entries, 1);

        // Owner deletion clears all entries under agent_a
        await queue.runOwner('agent_a', async () => {
            fs.rmSync(path.join(dir, 'agent_a'), { recursive: true, force: true });
        });
        assert.equal(queue.topicHistoryCache.getStats().entries, 0);
        await queue.dispose();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
