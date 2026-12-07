'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'), path=require('node:path'), os=require('node:os'), http=require('node:http');
const {createLibrary}=require('../modules/scholar/library');
test('显式入库，重启去重，范围内精排，回执不明不重发',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'scholar-index-')); t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const seen=[], folder='V学术论文库'; let malformed=false;
 const server=http.createServer(async(req,res)=>{ let body='';for await(const chunk of req) body+=chunk;const call=JSON.parse(body);seen.push({url:req.url,...call});res.setHeader('Content-Type','application/json');res.end(JSON.stringify(call.name==='DailyNote'?(malformed?{}:{result:{folder,fileName:'note.txt'}}):{original_plugin_output:`--- (来源: V学术论文库, 相关性: 95%)\n    [路径: file:///C:/test/${folder}/note.txt]\n摘要\n`})); });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
 const options={root,provider:{download:async()=>Buffer.from('%PDF-1.7\n')}, readSettings:async()=>({vcpToolUrl:`http://127.0.0.1:${server.address().port}`,vcpToolKey:'test'})};
 let lib=createLibrary(options);const record={source:'arxiv',id:'1234.56789',arxiv:'1234.56789v1',title:'语义',tags:['tag'],authors:[],date:'2025-04',abstract:'summary'};
 const {id}=lib.saveRecords([record]);await assert.rejects(lib.buildIndex(id),/下载/);await lib.download({id,mode:'pdf'});assert.equal(seen.length,0);
 const draft={id,title:'精修标题',abstract:'精修摘要',tags:['精修词']};assert.equal(await lib.buildIndex(draft),folder+'/note.txt');lib=createLibrary(options);await lib.buildIndex(id);assert.equal(seen.length,1);assert.equal(lib.get(id).record.title,record.title);assert.equal(lib.get(id).indexDraft.abstract,draft.abstract);
 assert.equal(seen[0].url,'/v1/human/tool');assert.equal(seen[0].arguments.Tag,'精修词');assert.match(seen[0].arguments.Content,/标题：精修标题/);assert.match(seen[0].arguments.Content,/本地论文：file:\/\/\//);
 assert.deepEqual((await lib.semanticSearch('语义')).ids,[id]);assert.deepEqual(seen[1].arguments,{query:'语义',folder,k:12,jev:'rrf'});
 malformed=true;const other=lib.saveRecords([{...record,id:'2234.56789',arxiv:'2234.56789v1'}]);await lib.download({id:other.id,mode:'pdf'});await assert.rejects(lib.buildIndex(other.id));lib=createLibrary(options);await assert.rejects(lib.buildIndex(other.id),/核对/);assert.equal(seen.length,3);
});