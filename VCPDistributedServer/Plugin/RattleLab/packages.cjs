'use strict';
const fs=require('node:fs');
const {createHash}=require('node:crypto');
// One reviewed release per crate, pinned with the plugin. No writable registry.
const lock=new Map([
 ['labmath',{version:'1.0.0',deps:[],hash:'7548ca5ad9869bed9663d66efc7c9174c9b3efafc35383fb69679745d8b52340'}],
 ['labstats',{version:'1.0.0',deps:[['labmath','1.0.0']],hash:'9c5539d9d0c0dffe76c653a09999cf037e8c90935c53ce72350ed458bec7500b'}]
]);
function plan(source){
 const roots=new Set(),done=new Set(),active=new Set(),mounts=[],inputs=[];
 function visit(name,version){
  const p=lock.get(name);
  if(!p)throw Error('UNKNOWN_PACKAGE:'+name);
  if(version && version!==p.version)throw Error('PACKAGE_VERSION:'+name+' expected '+p.version);
  if(done.has(name))return;
  if(active.has(name))throw Error('PACKAGE_CYCLE:'+name);
  active.add(name);
  for(const [dep,v] of p.deps)visit(dep,v);
  const dir=__dirname+'/packages',file=dir+'/'+name+'.rt',dest='/packages/'+name+'.rt';
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!fs.lstatSync(dir).isDirectory()||!stat?.isFile()||stat.size>65536||createHash('sha256').update(fs.readFileSync(file)).digest('hex')!==p.hash)throw Error('PACKAGE_MISMATCH:'+name);
  mounts.push('--ro-bind',file,dest);
  inputs.push([name+'='+dest,'core',...p.deps.map(([d])=>d)].join(','));
  active.delete(name);done.add(name);
 }
 for(const raw of source.split('\n')){
  const line=raw.trim();
  if(!line)continue;
  if(!line.startsWith('//'))break;
  if(!/^\/\/\s*@rattle-dep/.test(line))continue;
  const m=/^\/\/\s*@rattle-dep\s+([a-z][a-z0-9_]{0,31})(?:\s*=\s*([0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}))?$/.exec(line);
  if(!m)throw Error('BAD_PACKAGE_DECLARATION');
  visit(m[1],m[2]);roots.add(m[1]);
 }
 inputs.push(['app=main.rt','core',...roots].join(','));
 return {mounts,inputs};
}
module.exports={plan};
