'use strict';
const fs=require('node:fs/promises');
function safeURL(raw){
 try {
  if(typeof raw!=='string'||raw.length>4096)return '';
  const u=new URL(raw);
  if(!/^https?:$/.test(u.protocol)||u.username||u.password||/\b(?:oauth2?|callback|sso|reset-password)\b/i.test(u.pathname))return '';
  for(const k of u.searchParams.keys())if(/token|secret|password|session|signature|auth|api[_-]?key|^code$|^state$|^sig$/i.test(k))return '';
  if(/token|password|code=|secret|session|auth/i.test(u.hash))return '';
  return u.href;
 }catch{return ''}
}
const label=x=>String(x||'').trim().slice(0,256);
const esc=x=>String(x||'').replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');
function cleanSegment(raw,{lenient=false}={}){
 let s=String(raw||'').replace(/[\u0000-\u001f\u007f]/g,'');
 if(lenient)s=s.replace(/[\\/]+/g,'／');
 s=s.trim().normalize('NFC');
 if(!s)return '';
 if(lenient){
  if(s==='.')s='．';else if(s==='..')s='．．';
  return Array.from(s).slice(0,64).join('');
 }
 if(s==='.'||s==='..'||Array.from(s).length>64)throw Error('文件夹名称无效或超过 64 字');
 return s;
}
function normalizeFolderPath(raw,{lenient=false}={}){
 if(raw==null||raw==='')return '';
 if(typeof raw!=='string'&&!lenient)throw Error('文件夹路径无效');
 const rawParts=String(raw).replaceAll('\\','/').split('/').map(s=>cleanSegment(s,{lenient})).filter(Boolean);
 if(!rawParts.length)return '';
 const parts=lenient&&rawParts.length>8?[...rawParts.slice(0,7),rawParts.slice(7).join('／')]:rawParts;
 if(parts.length>8)throw Error('收藏夹嵌套不超过 8 层');
 const joined=parts.join('/');
 if(joined.length>256){
  if(!lenient)throw Error('文件夹路径超过 256 字');
  return joined.slice(0,256).replace(/\/+$/,'');
 }
 return joined;
}
const parentOf=p=>{const i=p.lastIndexOf('/');return i<0?'':p.slice(0,i)};
const leafOf=p=>{const i=p.lastIndexOf('/');return i<0?p:p.slice(i+1)};

class BrowserProfile {
 constructor(file){
  const {DatabaseSync}=require('node:sqlite');
  this.db=new DatabaseSync(file);
  this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1500;
   CREATE TABLE IF NOT EXISTS items(kind TEXT,url TEXT,title TEXT,folder TEXT,stamp INTEGER,hits INTEGER,PRIMARY KEY(kind,url));
   CREATE INDEX IF NOT EXISTS recent ON items(kind,stamp DESC);
   CREATE TABLE IF NOT EXISTS prefs(k TEXT PRIMARY KEY,v TEXT);`);
 }
 close(){this.db.close()}
 get(k){return this.db.prepare('SELECT v FROM prefs WHERE k=?').get(k)?.v}
 set(k,v){this.db.prepare('INSERT OR REPLACE INTO prefs VALUES (?,?)').run(k,String(v))}
 ensureFolders(fullPath,stamp=Date.now()){
  if(!fullPath)return;
  const parts=fullPath.split('/'),ins=this.db.prepare("INSERT OR IGNORE INTO items VALUES('folder',?,?,?,?,0)");
  let cur='';
  for(const seg of parts){
   const parent=cur;cur=cur?cur+'/'+seg:seg;
   ins.run(cur,seg,parent,stamp);
  }
 }
 save(kind,row,{lenientFolder=false}={}){
  const url=safeURL(row.url);if(!url)return false;
  const folder=kind==='bookmark'?normalizeFolderPath(row.folder,{lenient:lenientFolder}):'';
  const now=Date.now();
  this.db.prepare(`INSERT INTO items VALUES(?,?,?,?,?,1) ON CONFLICT(kind,url) DO UPDATE SET title=excluded.title,folder=excluded.folder,stamp=excluded.stamp,hits=hits+1`).run(kind,url,label(row.title)||url,folder,now);
  if(kind==='history'&&((this.visits=(this.visits||0)+1)%128===1))this.db.exec("DELETE FROM items WHERE rowid IN (SELECT rowid FROM items WHERE kind='history' ORDER BY stamp DESC LIMIT -1 OFFSET 20000)");
  return true;
 }
 visit(w){this.save('history',{url:w.getURL(),title:w.getTitle()})}
 title(w){this.db.prepare("UPDATE items SET title=? WHERE url=? AND kind='history'").run(label(w.getTitle()),safeURL(w.getURL()))}
 workspace(rows){
  const valid=rows.filter(t=>safeURL(t.url)).slice(0,80).map(t=>({url:t.url,title:label(t.title),active:!!t.active}));
  if(!rows.length||valid.length)this.set('desktop',JSON.stringify(valid));
 }
 inspectTree(dir=''){
  const target=normalizeFolderPath(dir);
  const bmGroups=this.db.prepare("SELECT folder,COUNT(*) AS c,MAX(stamp) AS s FROM items WHERE kind='bookmark' AND folder<>'' GROUP BY folder").all();
  const explicit=this.db.prepare("SELECT url AS path,stamp AS s FROM items WHERE kind='folder'").all();
  const map=new Map();
  const touch=(rawPath,directAdd=0,stamp=0)=>{
   const norm=normalizeFolderPath(rawPath,{lenient:true});if(!norm)return;
   const parts=norm.split('/');let cur='';
   for(let i=0;i<parts.length;i++){
    const parent=cur,seg=parts[i];cur=cur?cur+'/'+seg:seg;
    let node=map.get(cur);
    if(!node){node={path:cur,name:seg,parent,directCount:0,totalCount:0,folderCount:0,stamp:0};map.set(cur,node)}
    if(stamp>node.stamp)node.stamp=stamp;
    if(i===parts.length-1)node.directCount+=directAdd;
    node.totalCount+=directAdd;
   }
  };
  for(const r of explicit)touch(r.path,0,r.s||0);
  for(const g of bmGroups)touch(g.folder,g.c||0,g.s||0);
  for(const node of map.values())if(node.parent&&map.has(node.parent))map.get(node.parent).folderCount++;
  const collator=new Intl.Collator('zh-CN',{numeric:true,sensitivity:'base'});
  const all=[...map.values()].sort((a,b)=>collator.compare(a.path,b.path));
  const children=all.filter(n=>n.parent===target);
  const rootBookmarks=target===''?this.db.prepare("SELECT url,title,folder,stamp FROM items WHERE kind='bookmark' AND folder='' ORDER BY stamp DESC,rowid DESC LIMIT 100").all():[];
  return {folder:target,folders:all.map(n=>n.path),children,rootBookmarks};
 }
 subtree(rawFolder,limit=500){
  const root=normalizeFolderPath(rawFolder);if(!root)return {folder:'',folders:[],bookmarks:[],truncated:false};
  const {folders:allFolders}=this.inspectTree();
  const prefix=root+'/';
  const folders=allFolders.filter(f=>f===root||f.startsWith(prefix));
  const rows=this.db.prepare("SELECT url,title,folder,stamp FROM items WHERE kind='bookmark' AND (folder=? OR substr(folder,1,length(?)+1)=?||'/') ORDER BY stamp DESC,rowid DESC LIMIT ?").all(root,root,root,limit+1);
  const truncated=rows.length>limit;
  if(truncated)rows.pop();
  return {folder:root,folders,bookmarks:rows,truncated};
 }
 rewriteFolder(rawFrom,rawTo){
  const from=normalizeFolderPath(rawFrom);if(!from)return 0;
  const to=normalizeFolderPath(rawTo);
  if(to===from)return 0;
  if(to.startsWith(from+'/'))throw Error('不能将文件夹移动到自身子文件夹中');
  const mapPath=oldPath=>{
   if(oldPath===from)return to;
   const rest=oldPath.slice(from.length+1);
   return to?to+'/'+rest:rest;
  };
  const bms=this.db.prepare("SELECT url,folder FROM items WHERE kind='bookmark' AND (folder=? OR substr(folder,1,length(?)+1)=?||'/')").all(from,from,from);
  const dirs=this.db.prepare("SELECT url,stamp FROM items WHERE kind='folder' AND (url=? OR substr(url,1,length(?)+1)=?||'/')").all(from,from,from);
  if(!bms.length&&!dirs.length)return 0;
  const updBm=this.db.prepare("UPDATE items SET folder=? WHERE kind='bookmark' AND url=?");
  const delDir=this.db.prepare("DELETE FROM items WHERE kind='folder' AND url=?");
  const putDir=this.db.prepare("INSERT OR REPLACE INTO items VALUES('folder',?,?,?,?,0)");
  this.db.exec('BEGIN');
  try{
   for(const b of bms)updBm.run(mapPath(b.folder),b.url);
   for(const d of dirs)delDir.run(d.url);
   if(to)this.ensureFolders(to);
   for(const d of dirs){
    const next=mapPath(d.url);
    if(next)putDir.run(next,leafOf(next),parentOf(next),d.stamp||Date.now());
   }
   this.db.exec('COMMIT');
   return bms.length||dirs.length;
  }catch(e){this.db.exec('ROLLBACK');throw e}
 }
 async run(p,win){
  const {op,kind='bookmark'}=p;if(!['bookmark','history'].includes(kind))throw Error('未知档案');
  if(op==='lookup')return this.db.prepare("SELECT * FROM items WHERE kind='bookmark' AND url=?").get(safeURL(p.url))||null;
  if(op==='tree')return this.inspectTree(p.folder||'');
  if(op==='subtree')return this.subtree(p.folder||'',Math.max(1,Math.min(1000,p.limit|0||500)));
  if(op==='createFolder'){
   const path=normalizeFolderPath(p.folder);if(!path)throw Error('请输入文件夹名称');
   this.db.exec('BEGIN');
   try{this.ensureFolders(path);this.db.exec('COMMIT');return path}catch(e){this.db.exec('ROLLBACK');throw e}
  }
  if(op==='renameFolder')return this.rewriteFolder(p.from,p.to);
  if(op==='moveFolder'){
   const from=normalizeFolderPath(p.from);if(!from)return 0;
   const targetParent=normalizeFolderPath(p.to);
   const next=targetParent?normalizeFolderPath(targetParent+'/'+leafOf(from)):leafOf(from);
   return this.rewriteFolder(from,next);
  }
  if(op==='deleteFolder'){
   const dir=normalizeFolderPath(p.folder);if(!dir)throw Error('不能删除根目录');
   this.db.exec('BEGIN');
   try{
    const c1=this.db.prepare("DELETE FROM items WHERE kind='bookmark' AND (folder=? OR substr(folder,1,length(?)+1)=?||'/')").run(dir,dir,dir).changes;
    const c2=this.db.prepare("DELETE FROM items WHERE kind='folder' AND (url=? OR substr(url,1,length(?)+1)=?||'/')").run(dir,dir,dir).changes;
    this.db.exec('COMMIT');return c1+c2;
   }catch(e){this.db.exec('ROLLBACK');throw e}
  }
  if(op==='moveBookmark'){
   const src=await this.run({op:'lookup',url:p.url});if(!src||p.before===src.url)return false;
   const dst=p.before?await this.run({op:'lookup',url:p.before}):null;
   if(!dst){
    const folder=normalizeFolderPath(p.folder);
    if(folder)this.ensureFolders(folder);
    return this.save('bookmark',{...src,folder});
   }
   const rows=this.db.prepare("SELECT url FROM items WHERE kind='bookmark' AND url<>? ORDER BY stamp DESC,rowid DESC").all(src.url);
   rows.splice(rows.findIndex(r=>r.url===dst.url),0,src);
   const update=this.db.prepare("UPDATE items SET stamp=? WHERE kind='bookmark' AND url=?");
   this.db.exec('BEGIN');
   try{
    this.db.prepare("UPDATE items SET folder=? WHERE kind='bookmark' AND url=?").run(dst.folder,src.url);
    const now=Date.now();rows.forEach((r,i)=>update.run(now-i,r.url));this.db.exec('COMMIT');return true;
   }catch(e){this.db.exec('ROLLBACK');throw e}
  }
  if(op==='list'){
   const q=label(p.q).toLowerCase(),dir=p.folder?normalizeFolderPath(p.folder,{lenient:true}):'';
   const subtree=Boolean(p.subtree||(dir&&q));
   return this.db.prepare(`SELECT * FROM items WHERE (kind=? OR (?=1 AND kind IN ('bookmark','history'))) AND (?='' OR folder=? OR (?=1 AND substr(folder,1,length(?)+1)=?||'/')) AND instr(lower(title||' '||url||' '||folder),?)>0 ORDER BY kind,stamp DESC,rowid DESC LIMIT ? OFFSET ?`).all(kind,p.suggest?1:0,dir,dir,subtree?1:0,dir,dir,q,p.suggest?10:100,Math.max(0,p.offset|0));
  }
  if(op==='mark'){
   const folder=normalizeFolderPath(p.folder);
   if(!this.save('bookmark',{...p,folder}))throw Error('不保存含凭据或登录回调的地址');
   if(folder)this.ensureFolders(folder);
   return true;
  }
  if(op==='remove')return this.db.prepare('DELETE FROM items WHERE kind=? AND url=?').run(kind,p.url).changes;
  if(op==='clear')return this.db.prepare("DELETE FROM items WHERE kind='history'").run().changes;
  if(op==='restore')return JSON.parse(this.get('desktop')||'[]');
  if(op==='import'||op==='export'){
   const {dialog}=require('electron'); const opts={filters:[{name:'HTML',extensions:['html','htm']}]};
   if(op==='export'){
    const {filePath}=await dialog.showSaveDialog(win,{...opts,defaultPath:'Loom-bookmarks.html'});if(!filePath)return null;
    const {html,count}=this.exportHTML();
    await fs.writeFile(filePath,html);return count;
   }
   const {filePaths}=await dialog.showOpenDialog(win,opts);const file=filePaths[0];if(!file)return null;
   if((await fs.stat(file)).size>8388608)throw Error('书签文件超过 8 MiB');
   return this.importHTML(await fs.readFile(file,'utf8'));
  }
  throw Error('未知档案操作');
 }
 exportHTML(){
  const rows=this.db.prepare("SELECT url,title,folder FROM items WHERE kind='bookmark' ORDER BY stamp DESC,rowid DESC").all();
  const byFolder=new Map();
  for(const r of rows){
   const f=normalizeFolderPath(r.folder,{lenient:true});
   let list=byFolder.get(f);if(!list){list=[];byFolder.set(f,list)}
   list.push(r);
  }
  const {folders}=this.inspectTree();
  const childrenByParent=new Map();
  for(const f of folders){
   const p=parentOf(f);
   let list=childrenByParent.get(p);if(!list){list=[];childrenByParent.set(p,list)}
   list.push({path:f,name:leafOf(f)});
  }
  let out='<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<meta charset="utf-8"><title>Loom</title><h1>Loom</h1>\n<DL><p>\n';
  const emitLinks=(dir,pad)=>{
   for(const r of byFolder.get(dir)||[])out+=`${pad}<DT><A HREF="${esc(r.url)}">${esc(r.title)}</A>\n`;
  };
  const walk=(parent,depth)=>{
   const pad=' '.repeat(depth*2);
   emitLinks(parent,pad);
   for(const child of childrenByParent.get(parent)||[]){
    out+=`${pad}<DT><H3>${esc(child.name)}</H3>\n${pad}<DL><p>\n`;
    walk(child.path,depth+1);
    out+=`${pad}</DL><p>\n`;
   }
  };
  walk('',1);
  out+='</DL>\n';
  return {html:out,count:rows.length};
 }
 importHTML(html){
  const $=require('cheerio').load(html),links=$('a[href]'),dls=$('dl');
  if(links.length>20000)throw Error('书签超过两万条');
  const folderOfDl=dlNode=>{
   const chain=[dlNode,...$(dlNode).parents('dl').get()].reverse();
   const segs=chain.map(d=>cleanSegment($(d).prevAll('h3').first().text(),{lenient:true})).filter(Boolean);
   return normalizeFolderPath(segs.join('/'),{lenient:true});
  };
  let n=0;
  this.db.exec('BEGIN');
  try{
   dls.each((_,d)=>{const f=folderOfDl(d);if(f)this.ensureFolders(f)});
   links.each((_,a)=>{
    const parentDl=$(a).closest('dl').get(0);
    const folder=parentDl?folderOfDl(parentDl):'';
    if(this.save('bookmark',{url:$(a).attr('href'),title:$(a).text(),folder},{lenientFolder:true})){
     if(folder)this.ensureFolders(folder);
     n++;
    }
   });
   this.db.exec('COMMIT');return n;
  }catch(e){this.db.exec('ROLLBACK');throw e}
 }
}
module.exports={BrowserProfile,safeURL,normalizeFolderPath};