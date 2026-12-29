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
const esc=x=>x.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');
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
 save(kind,row){
  const url=safeURL(row.url);if(!url)return false;
  this.db.prepare(`INSERT INTO items VALUES(?,?,?,?,?,1) ON CONFLICT(kind,url) DO UPDATE SET title=excluded.title,folder=excluded.folder,stamp=excluded.stamp,hits=hits+1`).run(kind,url,label(row.title)||url,label(row.folder),Date.now());
  if(kind==='history'&&((this.visits=(this.visits||0)+1)%128===1))this.db.exec("DELETE FROM items WHERE rowid IN (SELECT rowid FROM items WHERE kind='history' ORDER BY stamp DESC LIMIT -1 OFFSET 20000)");
  return true;
 }
 visit(w){this.save('history',{url:w.getURL(),title:w.getTitle()})}
 title(w){this.db.prepare("UPDATE items SET title=? WHERE url=? AND kind='history'").run(label(w.getTitle()),safeURL(w.getURL()))}
 workspace(rows){this.set('desktop',JSON.stringify(rows.filter(t=>safeURL(t.url)).slice(0,80).map(t=>({url:t.url,title:label(t.title),active:!!t.active}))))}
 async run(p,win){
  const {op,kind='bookmark'}=p;if(!['bookmark','history'].includes(kind))throw Error('未知档案');
  if(op==='lookup')return this.db.prepare("SELECT * FROM items WHERE kind='bookmark' AND url=?").get(safeURL(p.url))||null;
  if(op==='renameFolder'&&label(p.from))return this.db.prepare("UPDATE items SET folder=? WHERE kind='bookmark' AND folder=?").run(label(p.to),label(p.from)).changes;
  if(op==='moveBookmark'){
   const src=await this.run({op:'lookup',url:p.url});if(!src||p.before===src.url)return false;
   const dst=p.before?await this.run({op:'lookup',url:p.before}):null;
   if(!dst)return this.save('bookmark',{...src,folder:p.folder});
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
   const q=label(p.q).toLowerCase();return this.db.prepare(`SELECT * FROM items WHERE (kind=? OR ?=1) AND (?='' OR folder=?) AND instr(lower(title||' '||url||' '||folder),?)>0 ORDER BY kind,stamp DESC,rowid DESC LIMIT ? OFFSET ?`).all(kind,p.suggest?1:0,label(p.folder),label(p.folder),q,p.suggest?10:100,Math.max(0,p.offset|0));
  }
  if(op==='mark'){if(!this.save('bookmark',p))throw Error('不保存含凭据或登录回调的地址');return true}
  if(op==='remove')return this.db.prepare('DELETE FROM items WHERE kind=? AND url=?').run(kind,p.url).changes;
  if(op==='clear')return this.db.prepare("DELETE FROM items WHERE kind='history'").run().changes;
  if(op==='restore')return JSON.parse(this.get('desktop')||'[]');
  if(op==='import'||op==='export'){
   const {dialog}=require('electron'); const opts={filters:[{name:'HTML',extensions:['html','htm']}]};
   if(op==='export'){
    const {filePath}=await dialog.showSaveDialog(win,{...opts,defaultPath:'Loom-bookmarks.html'});if(!filePath)return null;
    const rows=this.db.prepare("SELECT * FROM items WHERE kind='bookmark' ORDER BY folder,stamp").all();
    let out='<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<meta charset="utf-8"><title>Loom</title><h1>Loom</h1><DL><p>\n',folder='';
    for(const r of rows){if(r.folder!==folder){if(folder)out+='</DL><p>\n';folder=r.folder;if(folder)out+=`<DT><H3>${esc(folder)}</H3><DL><p>\n`}
     out+=`<DT><A HREF="${esc(r.url)}">${esc(r.title)}</A>\n`}
    await fs.writeFile(filePath,out+(folder?'</DL><p>':'')+'</DL>');return rows.length;
   }
   const {filePaths}=await dialog.showOpenDialog(win,opts);const file=filePaths[0];if(!file)return null;
   if((await fs.stat(file)).size>8388608)throw Error('书签文件超过 8 MiB');
   return this.importHTML(await fs.readFile(file,'utf8'));
  }
  throw Error('未知档案操作');
 }
 importHTML(html){
  const $=require('cheerio').load(html),links=$('a[href]');if(links.length>20000)throw Error('书签超过两万条');let n=0;
  this.db.exec('BEGIN');try{links.each((_,a)=>{const folder=$(a).parents('dl').map((i,d)=>$(d).prevAll('h3').first().text()).get().reverse().filter(Boolean).join('/');if(this.save('bookmark',{url:$(a).attr('href'),title:$(a).text(),folder}))n++});this.db.exec('COMMIT');return n}catch(e){this.db.exec('ROLLBACK');throw e}
 }
}
module.exports={BrowserProfile,safeURL};