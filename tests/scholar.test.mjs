import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLibrary, groupResults } from '../modules/scholar/library.js';
import { structured } from '../modules/scholar/sources.js';
import { layoutPdfPage } from '../modules/services/pdfRegionLayout.mjs';

const arxiv = {source:'arxiv',id:'1512.03385',arxiv:'1512.03385v1',doi:'10.48550/arxiv.1512.03385',title:'Residual learning',date:'2015-12-10',authors:['Author'],tags:['cs.CV'],abstract:'Abstract'};
const oa = {...arxiv,source:'openalex',id:'W2949650786',arxiv:'1512.03385',xml:true,pdf:true};
const journal = {...oa,id:'W2194775991',arxiv:'',doi:'10.1109/cvpr.2016.90'};

test('strong IDs unify a preprint, not a similar titled journal article', () => {
    const groups=groupResults([arxiv,journal,oa]);
    assert.equal(groups.length,2);
    assert.ok(groups.some(group=>group.length===2 && group.includes(arxiv) && group.includes(oa)));
});

test('search, late source, files, folder and original revision survive offline reopen',async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'vscholar-test-'));
    let service;
    t.after(async()=>{service?.close();await fs.rm(root,{recursive:true,force:true});});
    let current=arxiv, delayed=true;
    const provider={searchArxiv:async()=>[current],searchOpenAlex:async()=>{if(delayed)throw new Error('offline');return [oa,journal];},
        download:async(row,kind)=>{if(kind==='pdf')return Buffer.from('%PDF-1.7\n');
            if(kind==='html') return Buffer.from(`<article><h1>Title</h1><p>${row.arxiv}</p><script>alert(1)</script></article>`);
            throw new Error('not available');}};
    service=createLibrary({root,provider});
    const first=await service.search({query:'Residual'});
    assert.equal(first.warnings.length,1);
    const {id}=service.save(first.items[0].token);
    const {artifact:one}=await service.download({id});
    delayed=false;
    current={...current,arxiv:'1512.03385v2'};
    const later=await service.search({query:'Residual'});
    assert.equal(later.items.filter(item=>item.saved).length,1);
    assert.equal(service.save(later.items.find(item=>item.saved).token).id,id);
    assert.equal(service.list().items.length,1);
    const [{id:folder}]=service.createFolder('视觉');
    service.move({id,folder});
    const {artifact:two}=await service.download({id});
    assert.notEqual(one.hash,two.hash);
    assert.throws(()=>service.asset(id,'../outside','pdf'),/无效/);
    service.close(); service=createLibrary({root,provider:{download:()=>assert.fail('offline must not download')}});
    assert.equal(service.list({folder}).items[0].artifacts.length,2);
    const paperDir = path.join(root, 'papers', id);
    const manifest = JSON.parse(await fs.readFile(path.join(paperDir, 'paper.json'), 'utf8'));
    const old = manifest.artifacts.find(a => a.hash === one.hash);
    assert.equal(path.basename(old.reading.markdown), 'Residual learning.md');
    assert.match(await fs.readFile(path.join(paperDir, old.reading.markdown), 'utf8'), /1512\.03385v1/);
    await fs.unlink(path.join(paperDir, old.reading.blocks));
    assert.deepEqual((await service.read({id,...one})).map(block=>block.text),['Title','1512.03385v1']);
    assert.equal((await service.download({id})).artifact.hash,two.hash);
});

test('PDF text uses column order, bitmap stays a region, sparse scan falls back',()=>{
    const viewport={width:600,height:800,transform:[1,0,0,-1,0,800]};
    const lines=['This first paragraph is useful','There is a second line of text','And a third line of the column'];
    const textContent={items:[30,330].flatMap((x,column)=>lines.map((str,i)=>({str:`${column?'R':'L'} ${str}`,transform:[11,0,0,11,x,740-i*18],width:180,height:11})))};
    const ops={transform:12,paintImageXObject:85};
    const operatorList={fnArray:[12,85],argsArray:[[200,0,0,180,30,200],[]]};
    const layout=layoutPdfPage({viewport,operatorList,ops,textContent,pageNumber:2});
    assert.equal(layout.pageNumber,2);
    assert.deepEqual(layout.blocks.filter(block=>block.type==='text').map(block=>block.text[0]),['L','L','L','R','R','R']);
    assert.deepEqual(layout.blocks.find(block=>block.type==='figure').box,[.05,.525,230/600,.75]);
    const scan=layoutPdfPage({viewport,operatorList,ops,textContent:{items:[]},pageNumber:3});
    assert.deepEqual(scan.blocks,[{type:'page-image',box:[0,0,1,1]}]);
});

test('OpenAlex-only result with explicit arXiv identity can fetch versioned HTML',async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'vscholar-resolve-'));
    const provider={searchArxiv:async query=>query===oa.arxiv?[arxiv]:[],searchOpenAlex:async()=>[oa],
        download:async (row,kind)=>{assert.equal(row.arxiv,'1512.03385v1');assert.equal(kind,'html');return Buffer.from('<article><h1>Title</h1><p>Body</p></article>');}};
    const service=createLibrary({root,provider});
    t.after(async()=>{service.close();await fs.rm(root,{recursive:true,force:true});});
    const search=await service.search({query:'Only mirrored entry'});
    assert.deepEqual(search.items[0].sources,['openalex']);
    const {id}=service.save(search.items[0].token);
    const result=await service.download({id});
    assert.equal(result.artifact.revision,'arXiv 1512.03385v1');
    assert.equal(result.item.record.source,'arxiv');
});

test('rotated cropped viewport maps image coordinates to the same page canvas',()=>{
    const viewport={width:400,height:600,transform:[0,1,1,0,-20,-10]};
    const textContent={items:[{str:'This page still has native selectable text.',transform:[10,0,0,10,50,80],width:210,height:10}]};
    const operatorList={fnArray:[12,85],argsArray:[[90,0,0,100,70,100],[]]};
    const result=layoutPdfPage({viewport,textContent,operatorList,ops:{transform:12,paintImageXObject:85},pageNumber:1});
    assert.deepEqual(result.blocks.find(block=>block.type==='figure').box,[.2,.1,.45,.25]);
});

test('structured reading preserves real HTML/TEI tables and math without importing source markup', () => {
    const blocks = structured(Buffer.from(`<article><h2>Model Variations</h2>
        <p>A <math alttext="d_{model}"><mi>d</mi></math> model.</p>
        <figure><figcaption>Table 3</figcaption><table onclick="ignore()"><thead><tr><td rowspan="2">Size</td><th colspan="2">Score</th></tr><tr><th>BLEU</th><th>PPL</th></tr></thead>
        <tbody><tr><td><math alttext="n^{2}"/><script>discard me</script></td><td>25.8</td><td></td></tr></tbody></table></figure></article>`), 'html');
    assert.deepEqual(blocks.map(b => b.type), ['heading','paragraph','caption','table']);
    assert.deepEqual(blocks[1].parts, ['A ',{tex:'d_{model}'},' model.']);
    const [head, , data] = blocks[3].rows;
    assert.equal(head.group,'thead'); assert.equal(head.cells[0].header,true);
    assert.equal(head.cells[0].rowSpan,2); assert.equal(head.cells[1].colSpan,2);
    assert.deepEqual(data.cells.map(c => c.text), ['n^{2}','25.8','']);
    assert.doesNotMatch(JSON.stringify(blocks),/onclick|discard me/);
    const tei = structured(Buffer.from('<TEI><text><body><head>Results</head><figure><table><row role="label"><cell cols="2">Combined</cell></row><row><cell>A</cell><cell>B</cell></row></table></figure></body></text></TEI>'), 'tei');
    assert.equal(tei[1].rows[0].cells[0].colSpan,2);
    assert.equal(tei[1].rows[0].cells[0].header,true);
});


test('local PDF import preserves an offline copy and deduplicates only equal bytes', async t => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'vscholar-import-'));
    const root = path.join(temp, 'library');
    let service = createLibrary({ root, provider: {} });
    t.after(async () => { service.close(); await fs.rm(temp, { recursive: true, force: true }); });
    const original = path.join(temp, '研究.PDF');
    const duplicate = path.join(temp, '副本.pdf');
    const bytes = Buffer.from('%PDF-1.7\nfixture bytes for storage');
    await fs.writeFile(original, bytes);
    await fs.writeFile(duplicate, bytes);
    const first = await service.importPdf(original);
    const again = await service.importPdf(duplicate);
    assert.equal(first.item.id, again.item.id);
    assert.equal(again.item.record.title, '研究');
    assert.equal(again.item.record.source, 'local');
    assert.equal(path.basename(service.asset(first.item.id, first.artifact.hash, 'pdf')), '研究.PDF');
    await fs.writeFile(duplicate, '%PDF-1.7\nnew content');
    const other = await service.importPdf(duplicate);
    assert.notEqual(other.item.id, first.item.id);
    const scope = { id: first.item.id, hash: first.artifact.hash, kind: 'pdf' };
    for (let i = 0; i < 51; i++) await service.publishDiscussion({ ...scope, type:'comment', author:'Kerr', text:`Note ${i}` });
    assert.equal(service.listDiscussion({ id:other.item.id, hash:other.artifact.hash, kind:'pdf' }).items.length, 0);
    assert.throws(() => service.listDiscussion({ ...scope, id:other.item.id }), /不属于/);
    await fs.writeFile(duplicate, '<html>not PDF');
    await assert.rejects(service.importPdf(duplicate), /PDF 文件头/);
    await fs.unlink(original);
    service.close();
    service = createLibrary({ root, provider: {} });
    assert.equal(service.list().items.length, 2);
    const firstPage = service.listDiscussion(scope);
    assert.equal(firstPage.items.length, 50);
    assert.deepEqual(service.listDiscussion({ ...scope, after:firstPage.nextAfter }).items.map(row => [row.author, row.text]), [['Kerr', 'Note 50']]);
    assert.deepEqual(await fs.readFile(service.asset(first.item.id, first.artifact.hash, 'pdf')), bytes);
});


test('one paper directory carries records, source formats, category and review without a global store', async t => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'vscholar-portable-'));
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const A = path.join(base, 'A');
    const B = path.join(base, 'B');
    await fs.mkdir(A);
    await fs.writeFile(path.join(A, 'library.sqlite'), 'old store is deliberately ignored');
    const contents = Buffer.from('%PDF-1.7\nportable');
    const source = { ...arxiv, title: 'Residual learning: v1?' };
    const service = createLibrary({ root: A, provider: {
        searchArxiv: async () => [source], searchOpenAlex: async () => [],
        download: async (_row, kind) => kind === 'pdf' ? contents : kind === 'tex' ? Buffer.from([0x1f, 0x8b, 0x08]) : Buffer.from('<article><h1>Title</h1><p>Body</p></article>')
    } });
    const { id } = service.save((await service.search({ query: 'Residual' })).items[0].token);
    const [{ id: folder }] = service.createFolder('视觉');
    service.move({ id, folder });
    const [{ artifact: pdf }, { artifact: tex }] = await Promise.all([service.download({ id, mode: 'pdf' }), service.download({ id, mode: 'tex' })]);
    const { artifact: html } = await service.download({ id });
    const sourcePath = service.asset(id, pdf.hash, 'pdf');
    assert.equal(path.basename(sourcePath), 'Residual learning  v1.pdf');
    assert.match(service.asset(id, tex.hash, 'tex'), /\.tar\.gz$/);
    await service.publishDiscussion({ id, ...pdf, type:'annotation', target:1, author:'Kerr', text:'Verify page 1' });
    const paperDir = path.join(B, 'papers', id);
    await fs.cp(path.join(A, 'papers', id), paperDir, { recursive: true });
    const reopened = createLibrary({ root: B, provider: {} });
    const view = reopened.list();
    assert.equal(view.items[0].id, id);
    assert.equal(view.folders.find(f => f.id === view.items[0].folder).name, '视觉');
    assert.equal(view.items[0].artifacts.length, 3);
    assert.deepEqual((await reopened.read({ id, ...html })).map(block => block.text), ['Title', 'Body']);
    assert.equal(reopened.listDiscussion({ id, ...pdf }).items[0].target, 1);
    assert.equal(await fs.readFile(path.join(A, 'library.sqlite'), 'utf8'), 'old store is deliberately ignored');
    const oldFile = reopened.asset(id, pdf.hash, 'pdf');
    const renamed = path.join(path.dirname(oldFile), '我的论文.pdf');
    await fs.rename(oldFile, renamed);
    const ambiguous = path.join(path.dirname(oldFile), '同内容.pdf');
    await fs.copyFile(renamed, ambiguous);
    assert.throws(() => reopened.asset(id, pdf.hash, 'pdf'), /多个同内容/);
    await fs.unlink(ambiguous);
    assert.equal(reopened.asset(id, pdf.hash, 'pdf'), renamed);
    const manifest = JSON.parse(await fs.readFile(path.join(paperDir, 'paper.json'), 'utf8'));
    assert.equal(path.resolve(paperDir, manifest.artifacts.find(a => a.kind === 'pdf').path), renamed);
    await fs.writeFile(renamed, Buffer.from(contents.toString().replace('portable', 'tampered')));
    assert.throws(() => reopened.asset(id, pdf.hash, 'pdf'), /已变更/);
    assert.equal(reopened.listDiscussion({ id, ...pdf }).items.length, 1);
});
