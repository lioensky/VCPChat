'use strict';
const fs=require('node:fs'),path=require('node:path'),{spawnSync}=require('node:child_process');
// Trusted development machines only. Namespaces are not a VM for hostile code.
function local({id,version,target,source}) {
 const home=process.env.RATTLELAB_TRUSTED_SDK;
 if(target!=='linux-x64'||!path.isAbsolute(home)) throw Error('BAD_LOCAL_CONFIG');
 const {mounts,inputs}=require('./packages.cjs').plan(source);
 const tmp=fs.mkdtempSync('/tmp/rattlelab-');
 const reply=(state,stderr='',exitCode=null,stdout='')=>({id,version,target,state,stderr,stdout,exitCode});
 function run(build,args){
  return spawnSync('/usr/bin/systemd-run',['--user','--scope','--quiet','-p','TasksMax=64','-p','MemoryMax=3G','-p','RuntimeMaxSec='+(build?32:4),'/usr/bin/prlimit','--core=0','--fsize=16777216','--cpu='+(build?30:3),'--as=4294967296','--','/usr/bin/bwrap','--unshare-all','--die-with-parent','--new-session','--clearenv','--cap-drop','ALL','--dev','/dev','--tmpfs','/tmp',...args],{env:{XDG_RUNTIME_DIR:process.env.XDG_RUNTIME_DIR,PATH:'/usr/bin'},encoding:'utf8',timeout:build?35000:4000,killSignal:'SIGKILL',maxBuffer:16384});
 }
 function fail(r){
  if(r.error?.code==='ETIMEDOUT')return reply('timeout');
  if(r.error?.code==='ENOBUFS')return reply('limit');
  if(r.error||r.stderr?.startsWith('Failed ')||r.stderr?.startsWith('bwrap:')||r.stderr?.startsWith('prlimit:'))return reply('node_error',r.error?.code||r.stderr);
  if(r.signal)return reply('runtime_error',r.signal);
 }
 try {
  fs.writeFileSync(tmp+'/main.rt',source,{mode:0o600});
  const c=run(true,[...mounts,'--ro-bind',home+'/build/rattle','/rattle','--ro-bind',home+'/library','/library','--bind',tmp,'/work','--chdir','/work','/rattle','build','--unproved','--crate-name','app','--library-crates','core','core=/library/core/src/lib.rt',...inputs,'--output','dev']);
  const error=fail(c);if(error)return error;
  if(c.status!==0)return reply('compile_error',c.stderr||c.stdout);
  if(!fs.lstatSync(tmp+'/dev').isFile())return reply('node_error');
  const r=run(false,['--ro-bind',tmp+'/dev','/app','--chdir','/tmp','/app']);
  return fail(r)||(r.status>=129&&r.status<=192?reply('runtime_error','Ambiguous signal or exit: '+r.status):reply('exited',r.stderr,r.status,r.stdout));
 } finally {fs.rmSync(tmp,{recursive:true,force:true});}
}
module.exports={local};
