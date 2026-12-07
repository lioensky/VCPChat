const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'), os=require('node:os'), path=require('node:path');
const {createLibrary}=require('../modules/scholar/library');
for(const kind of ['tei','html']) test(`${kind}: reviewed translation survives reopen and refresh`,async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'scholar-review-')); t.after(()=>fs.rm(root,{recursive:true,force:true}));
 let calls=0; const options={root,provider:{download:async()=>Buffer.from(kind==='tei'?'<TEI><text><body><p>First paragraph.</p><p>Second paragraph.</p></body></text></TEI>':'<article><p>First paragraph.</p><p>Second paragraph.</p></article>')}, translate:async()=>({text:`机器译文${++calls}`})};
 let lib=createLibrary(options); const {id}=lib.saveRecords([{id:'1111.11111',source:kind==='tei'?'openalex':'arxiv',arxiv:kind==='html'?'1111.11111v1':'',xml:true,title:'Paper',date:'',authors:[],abstract:'',tags:[]}]);
 const {artifact}=await lib.download({id}); assert.equal(artifact.kind,kind); const scope={id,kind,hash:artifact.hash};const {blocks}=await lib.translationView(scope); const params={...scope,blockId:blocks[0].id};
 const initial=await lib.translateBlock(params); await lib.translateBlock({...params,before:initial.text,revision:'人工校订'},false);
 lib=createLibrary(options);const restored=await lib.translationView(scope);assert.equal(restored.cached[params.blockId].revision,'人工校订');assert.equal(calls,1);assert.equal(restored.blocks[0].text,'First paragraph.');
 await assert.rejects(lib.translateBlock({...params,before:initial.text,revision:'过期修改'},false)); const refreshed=await lib.translateBlock({...params,refresh:true});assert.equal(refreshed.revision,'人工校订');assert.equal(refreshed.text,'机器译文2');
});