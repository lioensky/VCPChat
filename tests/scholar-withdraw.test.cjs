'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs/promises'), os=require('node:os'), path=require('node:path');
const {createLibrary}=require('../modules/scholar/library');
test('mixed withdrawal keeps original PDF and retries only known notes after restart',async t=>{
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'scholar-withdraw-'));t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
 const root=path.join(tmp,'Scholar'), file=path.join(tmp,'paper.pdf'), note='V学术论文库/abc.txt'; await fs.writeFile(file,'%PDF-1.7\nfixture');
 let online=false;const calls=[];const options={root,readSettings:async()=>({vcpToolKey:'test'}),post:async (_,name,args)=>{if(name==='DailyNote')return {ok:true,json:async()=>({folder:'V学术论文库',fileName:'abc.txt'})};calls.push(args);if(!online)throw Error('offline');return {ok:true,json:async()=>({items:[{url:note,status:'success'}]})};}};
 let lib=createLibrary(options);const {item}=await lib.importPdf(file);await lib.buildIndex({id:item.id,title:'paper',abstract:'',tags:['test']});
 const other=lib.saveRecords([{source:'local',id:'different',title:'book',abstract:'',authors:[],tags:[]}]);const result=await lib.withdraw([item.id,other.id,other.id]);assert.equal(result.pending,1);assert.equal(result.removed.length,2);assert.equal(lib.list().items.length,0);assert.equal(await fs.readFile(file,'utf8'),'%PDF-1.7\nfixture');assert.deepEqual(await fs.readdir(path.join(root,'papers')),[]);assert.equal(calls.at(-1).urls,note);
 online=true;lib=createLibrary(options);for(let i=0;i<100&&lib.list().warnings.length;i++)await new Promise(r=>setTimeout(r,10));assert.deepEqual(await fs.readdir(path.join(root,'withdrawals')),[]);assert.equal(calls.at(-1).command,'archive');
});