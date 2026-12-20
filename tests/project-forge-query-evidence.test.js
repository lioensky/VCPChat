'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runQuery } = require('../VCPDistributedServer/Plugin/ProjectForge/queryRunner');

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-evidence-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.writeFile(path.join(root, 'a.js'), 'function send() {}\nsend();\nsend();\n');
    return (code, options) => runQuery({ root, code, ...options });
}

test('coverage survives RPC; last-file cap and concurrent empty scans stay independent', async t => {
    const run = await fixture(t);
    const [a, b, c, d, stable] = await run(`
        const [a,b,c,d] = await Promise.all([q.search('send',{max_results:1}),q.search('none'),q.files('*.js'),q.files('*.ts')]);
        return [a.meta,b.meta,c.meta,d.meta,Array.isArray(a) && !Object.keys(a).includes('meta') &&
            !a.map(x=>x).meta && Object.isFrozen(a.meta.reasons) && c[0].endsWith('.js')];`);
    assert.equal(a.coverage, 'partial');
    assert.deepEqual(a.reasons, ['hit_limit']);
    assert.equal(a.hitLimitReached, true);
    for (const m of [b,c,d]) assert.equal(m.coverage, 'complete');
    assert.equal(d.scannedFiles, 0);
    assert.equal(stable, true);
});

test('native stats, skipped files, folded refs, missing stats and capped callers', async t => {
    const run = await fixture(t);
    const indexer = {
        listFiles: async () => ({ files: [], truncated: true }),
        searchText: async () => ({ fallbackRegex: false, hits: [], truncated: false, scannedFiles: 0,
            candidateFiles: 1, skippedLargeFiles: 1, skippedBinaryFiles: 0 }),
        codeUnitCallers: async () => ({ files: [], scannedFiles: 0, truncated: true }),
    };
    const refsProvider = async name => name === 'unknown' ? {} : { folded: [{file:'a.js',count:2}] };
    const all = await run(`return [(await q.files()).meta,(await q.search('a')).meta,(await q.refs('send')).meta,
        (await q.refs('unknown')).meta,(await q.unitCallers('a.js#send')).meta]`, {indexer, refsProvider});
    assert.deepEqual(all.map(m => m.coverage), ['partial','partial','partial','unknown','partial']);
    assert.deepEqual(all.map(m => m.reasons[0]), ['file_limit','large_files','folded','missing_stats','truncated']);
});
