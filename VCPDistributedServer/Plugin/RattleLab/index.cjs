'use strict';
const fs=require('node:fs'), path=require('node:path'), crypto=require('node:crypto');
const {spawnSync}=require('node:child_process');
const spec=require('./win04.cjs');
const local=name=>path.join(__dirname,name);
const info={platform:process.platform,arch:process.arch,proof:'NOT_RUN',component:'win04',expectedDll:spec.dll};
const supported=require('./platform.cjs').detect().win04;
function check(name,expected){
  const file=local(name);
  if(!fs.lstatSync(file,{throwIfNoEntry:false})?.isFile() || crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')!==expected) throw Error('MISMATCH:'+name);
}
function main(q){
  if(!q || typeof q!=='object' || Array.isArray(q)) throw Error('BAD_REQUEST');
  const {command,component='win04',fn}=q;
  if(component!=='win04') throw Error('UNKNOWN_COMPONENT');
  if(!['Status','Run','Verify'].includes(command)) throw Error('UNKNOWN_COMMAND');
  const keys=command==='Run'?['command','component','fn','values']:['command','component'];
  if(Object.keys(q).some(k=>!keys.includes(k))) throw Error('UNKNOWN_FIELD');
  const run=command==='Run';
  const values=run?spec.inputs(fn,typeof q.values==='string'?JSON.parse(q.values):q.values):[];
  check('lab.dll',spec.dll); check('verify.py',spec.verifier); check('run.py','f018b467c336118b4d627ecfcc06b25dfd75b14263e777e2b495d985abb4a8a4');
  const base={...info,command,platformSupported:supported,files:'matched',dll:spec.dll};
  if(command==='Status') return {...base,functions:[...spec.signatures.keys()],python:'NOT_CHECKED'};
  if(!supported) throw Error('WINDOWS_X64_REQUIRED');
  const args=run?[local('run.py'),spec.dll,fn,...values]:[local('verify.py'),spec.dll];
  const r=spawnSync('python.exe',['-I','-B',...args],{cwd:__dirname,windowsHide:true,timeout:45000,maxBuffer:8192,encoding:'utf8'});
  if(r.error || r.status!==0) throw Error(r.error?.code || 'PYTHON_RUNNER_FAILED');
  const out=r.stdout.trim().replace(/\r\n/g,'\n');
  if(!run){
    if(out!==spec.report) throw Error('ORACLE_MISMATCH');
    return {...base,passed:154747,report:out};
  }
  if(!/^(0|[1-9][0-9]{0,19})$/.test(out) || BigInt(out)>=(1n<<(fn==='pack'?32n:64n))) throw Error('INVALID_RESULT');
  return {...base,fn,value:out};
}
module.exports={main};
if(require.main===module) try {
  const raw=fs.readFileSync(0);
  if(raw.length>4096) throw Error('REQUEST_TOO_LARGE');
  console.log(JSON.stringify({status:'success',result:main(JSON.parse(raw.toString('utf8')))}));
} catch(e){console.log(JSON.stringify({status:'error',error:e instanceof SyntaxError?'INVALID_JSON':e.code||e.message,...info}));}
