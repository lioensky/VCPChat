const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {BrowserProfile,safeURL,normalizeFolderPath}=require('../modules/loom/browserProfile');
test('sensitive and non-web addresses',()=>{for(const u of ['file:///a','javascript:1','https://example.org/?code=x','https://a:b@example.org','https://x.org/#access_token=bad','https://x.org/oauth/callback','https://example.org/?api_key=1'])assert.equal(safeURL(u),'')});
test('restart, folder import, history independence, workspace and zoom',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'loom-profile-')),file=path.join(root,'test.db');let p=new BrowserProfile(file);t.after(()=>{p.close();fs.rmSync(root,{recursive:true,force:true})});
 const url='https://example.org/';p.set('zoom:https://example.org',1.25);p.workspace([{url,active:true},{url:'https://u:p@a.org'}]);
 assert.equal(p.importHTML('<dl><dt><h3>开发</h3><dl><dt><a href="https://example.org/">Rust</a><dt><a href="javascript:1">invalid</a></dl></dl>'),1);
 p.save('history',{url});p.save('history',{url});p.close();p=new BrowserProfile(file);
 assert.equal(p.get('zoom:https://example.org'),'1.25');assert.equal((await p.run({op:'restore'})).length,1);
 assert.equal((await p.run({op:'list',kind:'history'}))[0].hits,2);
 assert.equal((await p.run({op:'list',folder:'不存在'})).length,0);
 assert.equal((await p.run({op:'list',suggest:true,q:'example'})).length,2);
 await p.run({op:'clear'});assert.equal((await p.run({op:'list',kind:'history'})).length,0);assert.equal((await p.run({op:'list',q:'rust'}))[0].folder,'开发');
});
test('bookmark reorder, folder rename and move out',async t=>{
 const p=new BrowserProfile(':memory:');t.after(()=>p.close());
 const a='https://a.org/',b='https://b.org/';
 p.save('bookmark',{url:a});p.save('bookmark',{url:b,folder:'docs'});
 await p.run({op:'moveBookmark',url:a,before:b});
 assert.deepEqual((await p.run({op:'list',folder:'docs'})).map(r=>r.url),[a,b]);
 assert.equal(await p.run({op:'renameFolder',from:'docs',to:'开发'}),2);
 await p.run({op:'moveBookmark',url:b,folder:''});
 assert.equal((await p.run({op:'list',folder:'开发'})).length,1);
});
test('nested folder tree, wildcard isolation, cycle guard, >100 bookmark bar aggregation and lossless HTML round-trip',async t=>{
 const p=new BrowserProfile(':memory:');t.after(()=>p.close());
 assert.equal(normalizeFolderPath(' //研发/\\前端//Vue/ '),'研发/前端/Vue');
 assert.throws(()=>normalizeFolderPath('研发/../逃逸'),/无效/);
 assert.throws(()=>normalizeFolderPath('a/b/c/d/e/f/g/h/i'),/8 层/);
 assert.equal(await p.run({op:'createFolder',folder:'研发/前端/空子夹'}),'研发/前端/空子夹');
 await p.run({op:'mark',url:'https://root.example.org/',title:'Root'});
 await p.run({op:'mark',url:'https://vue.example.org/',title:'Vue Docs',folder:'研发/前端/Vue'});
 await p.run({op:'mark',url:'https://wild1.example.org/',title:'Wild 1',folder:'100%_精选/子项'});
 await p.run({op:'mark',url:'https://wild2.example.org/',title:'Wild 2',folder:'100a_精选/子项'});
 for(let i=0;i<110;i++)await p.run({op:'mark',url:`https://bulk-${i}.example.org/`,title:`Bulk ${i}`,folder:'海量归档'});

 // Top-level bar tree must retain all top folders even past 100 bookmarks, without leaking folder rows into suggest.
 const rootTree=await p.run({op:'tree'});
 assert.deepEqual(rootTree.children.map(c=>c.name).sort(),['100%_精选','100a_精选','海量归档','研发'].sort());
 assert.equal(rootTree.rootBookmarks.length,1);
 const suggestions=await p.run({op:'list',suggest:true,q:'前端'});
 assert.ok(suggestions.every(r=>r.kind!=='folder'));

 // Subtree search penetrates descendants, while direct list stays scoped to exact folder.
 assert.equal((await p.run({op:'list',folder:'研发'})).length,0);
 assert.equal((await p.run({op:'list',folder:'研发',q:'vue'}))[0].url,'https://vue.example.org/');

 // Wildcard safety: renaming '100%_精选' must never touch '100a_精选'.
 await p.run({op:'renameFolder',from:'100%_精选',to:'百分百精选'});
 assert.equal((await p.run({op:'lookup',url:'https://wild1.example.org/'})).folder,'百分百精选/子项');
 assert.equal((await p.run({op:'lookup',url:'https://wild2.example.org/'})).folder,'100a_精选/子项');

 // Cycle guard & cascading move/rename/unpack/delete.
 await assert.rejects(()=>p.run({op:'renameFolder',from:'研发',to:'研发/前端/自环'}),/子文件夹/);
 await p.run({op:'createFolder',folder:'总工程'});
 await p.run({op:'moveFolder',from:'研发',to:'总工程'});
 assert.equal((await p.run({op:'lookup',url:'https://vue.example.org/'})).folder,'总工程/研发/前端/Vue');
 assert.ok((await p.run({op:'tree'})).folders.includes('总工程/研发/前端/空子夹'));

 // Lossless nested HTML export -> fresh DB import (including empty nested folder & slash-in-H3 safety).
 const {html,count}=p.exportHTML();
 assert.equal(count,114);
 const p2=new BrowserProfile(':memory:');t.after(()=>p2.close());
 assert.equal(p2.importHTML(html),114);
 assert.equal((await p2.run({op:'lookup',url:'https://vue.example.org/'})).folder,'总工程/研发/前端/Vue');
 assert.ok((await p2.run({op:'tree'})).folders.includes('总工程/研发/前端/空子夹'));
 assert.equal(p2.importHTML('<dl><dt><h3>CI/CD\u0000</h3><dl><dt><a href="https://ci.example.org/">Pipeline</a></dl></dl>'),1);
 assert.equal((await p2.run({op:'lookup',url:'https://ci.example.org/'})).folder,'CI／CD');

 // Unpack folder to root (to: '') & subtree delete.
 await p2.run({op:'renameFolder',from:'总工程',to:''});
 assert.equal((await p2.run({op:'lookup',url:'https://vue.example.org/'})).folder,'研发/前端/Vue');
 await p2.run({op:'deleteFolder',folder:'研发'});
 assert.equal(await p2.run({op:'lookup',url:'https://vue.example.org/'}),null);
 assert.ok(!(await p2.run({op:'tree'})).folders.some(f=>f==='研发'||f.startsWith('研发/')));
});