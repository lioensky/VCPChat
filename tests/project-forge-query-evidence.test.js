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

test('native path reuse never admits a rejected path or overwrites the last safe one', async t => {
    const run = await fixture(t);
    const hits = ['a.js','a.js','../bad','../bad','a.js','./b.js','a.js'].map((path,i) => ({path,line:i+1,text:'send'}));
    const indexer = {searchText:async () => ({fallbackRegex:false,hits,scannedFiles:2,candidateFiles:2,
        skippedLargeFiles:0,skippedBinaryFiles:0,filesTruncated:false,truncated:false})};
    const [rows,meta] = await run(`const h=await q.search('send');return [h.map(r=>[r.path,r.line]),h.meta];`,{indexer});
    assert.deepEqual(rows,[['a.js',1],['a.js',2],['a.js',5],['b.js',6],['a.js',7]]);
    assert.equal(meta.coverage,'partial');
});
test('at cap only full native evidence can disprove overflow', async t => {
    const run = await fixture(t);
    const hits = [{path:'a.js',line:2,text:'send();'}];
    const base = {fallbackRegex:false, hits, scannedFiles:1, candidateFiles:1, skippedLargeFiles:0,
        skippedBinaryFiles:0, filesTruncated:false, truncated:false};
    for (const overrides of [{}, {truncated:true}, {filesTruncated:true}, {skippedBinaryFiles:undefined},
        {skippedLargeFiles:-1}, {candidateFiles:2}, {candidateFiles:2,skippedBinaryFiles:1},
        {hits:[{path:'../outside.js'}, ...hits]}, {filesTruncated:undefined}]) {
        let diag;
        const meta = await run(`return (await q.search('send',{max_results:1})).meta`, {
            indexer:{searchText:async () => ({...base,...overrides})}, onDiagnostics:d => { diag=d; }
        });
        assert.equal(meta.hitLimitReached, true);
        assert.equal(meta.coverage, Object.keys(overrides).length ? 'partial' : 'complete', JSON.stringify(overrides));
        assert.equal(diag.searches[0].readBytes, null);
        assert.equal(diag.searches[0].diskReads, null);
    }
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
