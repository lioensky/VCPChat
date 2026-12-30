'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {renderQuery} = require('../VCPDistributedServer/Plugin/ProjectForge/queryReceipt');
const {columns, searchWindows} = require('../VCPDistributedServer/Plugin/ProjectForge/queryViews');

test('files: JSON transport skips discarded methods, host and VM keep path semantics', async () => {
    const {createPrimitives} = require('../VCPDistributedServer/Plugin/ProjectForge/queryPrimitives');
    const {runQuery} = require('../VCPDistributedServer/Plugin/ProjectForge/queryRunner');
    const name = 'project-forge-query-views.test.js';
    for (const indexer of [undefined, {listFiles: async () => ({files:[{path:name,size:99}],truncated:false})}]) {
        const opts = {root:__dirname,indexer,cacheScan:true};
        const host = await createPrimitives(opts);
        const wire = await createPrimitives({...opts,jsonFileEntries:true});
        try {
            const rows = await host.files(name);
            assert.equal(rows.length,1);
            assert.equal(String(rows[0]),name);
            assert.ok(rows[0].endsWith('.js'));
            for (let pass = 0; pass < 2; pass++) {
                const bare = await wire.files(name);
                assert.equal(bare[0].endsWith,undefined);
                assert.equal(JSON.stringify(bare),JSON.stringify(rows));
                assert.deepEqual(bare.meta,rows.meta);
            }
            const actual = await runQuery({...opts,code:
                'const rows=await q.files(' + JSON.stringify(name) + ');const x=rows[0];' +
                'return [String(x),x.endsWith(".js"),Object.keys(x),rows.meta.coverage,(await q.read(x)).startsWith("\'use strict\'")];'});
            assert.deepEqual(actual,[name,true,['path','size'],rows.meta.coverage,true]);
        } finally {
            await host.dispose?.();
            await wire.dispose?.();
        }
    }
});

test('compound source: preserves CRLF, trailing newline, backticks and other data; skips unsafe or unprofitable text', () => {
    const src = '  const whale = "鲸🐳";\r\n'.repeat(60) + '````\n';
    const v = {src, flags:[null, false, 0], error:'timeout'};
    for (const fmt of ['auto','compact']) {
        const text = renderQuery(v, fmt);
        assert.equal(text, '"src":\n`````\n' + src + '\n`````\n"flags": [null,false,0]\n"error": "timeout"');
        assert.ok(Buffer.byteLength(text) < Buffer.byteLength(JSON.stringify(v)));
    }
    assert.equal(renderQuery(v, 'json'), JSON.stringify(v));
    for (const x of [{src:src+'\0'}, {src:src+'\ud800'}, {src:'abc\n'}, {...v, _truncated:true}, {src:src+'`'.repeat(500)}]) {
        assert.equal(renderQuery(x,'auto'), JSON.stringify(x));
    }
});

test('columns: inverse keeps duplicate rows, types, order and file aliases; no silent missing fields', () => {
    const rows = [null, false, '0', 0, '0', null].map((n,i) => {
        const path = 'long/root/鲸/' + (i % 2) + '.js';
        return {path, file:path, verified:n};
    });
    const [header, ...data] = renderQuery(rows,'auto').split('\n');
    assert.equal(header, 'columns=["path","verified"] pathPrefix="long/root/鲸/" file=path');
    assert.deepEqual(data.map(line => {
        const [suffix,verified] = JSON.parse(line);
        const path = 'long/root/鲸/' + suffix;
        return {path,file:path,verified};
    }),rows);
    assert.equal(renderQuery(rows,'json'),JSON.stringify(rows));
    assert.doesNotMatch(columns([...rows, {...rows[0],file:'other'}]), /file=path/);
    for (const row of [{path:'x'}, {...rows[0],other:null}, {...rows[0],verified:[]}, null]) assert.equal(columns([...rows,row]), null);
});

test('window scalar boundaries: only tab, printable text and well-formed pairs survive', () => {
    const row = {path:'x', line:1};
    for (const n of [0,8,9,10,13,31,32,126,127,128,159,160,0xd7ff,0xd800,0xdfff,0xe000,0xffff,0x10000,0x10ffff]) {
        const text = String.fromCodePoint(n);
        const accepted = text === '\t' || !/[\p{Cc}\p{Cs}]/u.test(text);
        assert.equal(Boolean(searchWindows([{...row,text}])),accepted,n.toString(16));
        assert.equal(Boolean(searchWindows([{...row,text:'x',context:['2: '+text]}])),accepted,n.toString(16));
    }
});

test('window budget counts UTF-8 bytes including separate fences and validates the overflow suffix', () => {
    const a = {path:'鲸.js', line:2, text:'````', context:['1: 🐳','3: ']};
    const b = {path:'dir/b.js', line:100, text:'β'};
    const rows = [a,b];
    const full = searchWindows(rows);
    const bytes = Buffer.byteLength(full);
    assert.ok(full.includes('`````\n'));
    assert.equal(searchWindows(rows,bytes),full);
    assert.equal(searchWindows(rows,bytes - 1),undefined);
    assert.equal(searchWindows([...rows,b],1),null);
});

test('search: exact windows are reconstructable, lexical conflicts, reordered hits and extra fields fall back', () => {
    const path = 'a.js';
    const a = {path,line:2,text:'b',context:['1: a','3: c']};
    const b = {path,line:3,text:'c',context:['2: b','4: ']};
    const v = [a,b,{...a,path:'other.js'}];
    const s = renderQuery(v,'auto',{root:'search'});
    assert.match(s,/ L1 \| a\n>\[1:3\] L2 \| b\n>\[2:4\] L3 \| c\n {2}L4 \| \n/);
    assert.match(s,/other\.js/);
    assert.equal(renderQuery(v,'json',{root:'search'}), JSON.stringify(v));
    assert.equal(renderQuery(v,'auto',{root:'search'},40), JSON.stringify(v));
    for (const bad of [[a,{...b,text:'different'}],[b,a],[a,a],[{...b,context:['1: gap']}],[{...a,context:['01: x']}],[{...a,hidden:true}]]) {
        assert.equal(searchWindows(bad),null);
        assert.equal(renderQuery(bad,'auto',{root:'search'}), JSON.stringify(bad));
    }
});

test('refs: one direct read only; constants, alias, path and order round trip under a strict byte limit', () => {
    const {directView} = require('../VCPDistributedServer/Plugin/ProjectForge/queryReceipt');
    const base = 'root/' + 'module/'.repeat(8);
    const usages = Array.from({length:80}, (_,i) => {
        const path = base + (i % 3) + '.js';
        return {path,file:path,line:i+1,confidence:'verified',test:false,['__proto__']:null,snippet:'🐳'+i};
    });
    const frame = {$coverage:{coverage:'partial',reasons:['folded']},value:{truncated:true,usages}};
    const wire = JSON.stringify(frame);
    const view = (code, budget=12000) => directView(code, 'refs', frame, wire, budget);
    const code = "return await q.refs('fn()', {glob:'src/*.js', limit:80});";
    const text = view(code);
    assert.match(text,/partial.*folded/);
    assert.match(text,/"truncated": true/);
    const [header,...lines] = text.slice(text.indexOf('columns=')).split('\n');
    assert.ok(header.startsWith(`columns=["path","line","snippet"] pathPrefix="${base}" file=path fixed=`));
    const fixed = JSON.parse(header.split(' fixed=')[1]);
    assert.deepEqual(lines.map(s => {
        const [suffix,line,snippet] = JSON.parse(s);
        return {...fixed,path:base+suffix,file:base+suffix,line,snippet};
    }),usages);
    for (const other of ["return q.files()", "return q.refs('fn').then(x=>x)","return q.refs(`fn`)","return q.refs('fn'); q.files()", "return q.refs('x' /* comment */)"]) assert.equal(view(other),null);
    assert.equal(view(code, 300),null);
    assert.equal(view(code, Buffer.byteLength(wire)),null);
    assert.equal(view(code, Math.ceil(Buffer.byteLength(wire)/3)),text);
    usages[79].test = true;
    assert.match(columns(usages),/^columns=\["path","line","test","snippet"\]/);
});
