const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {BrowserProfile,safeURL}=require('../modules/loom/browserProfile');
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