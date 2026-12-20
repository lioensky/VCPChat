'use strict';
const {randomUUID}=require('node:crypto');
// Target is supplied by the host, never by the agent.
function exact(obj,keys){
  if(!obj || typeof obj!=='object' || Array.isArray(obj) || Object.keys(obj).length!==keys.length || keys.some(k=>!Object.hasOwn(obj,k))) throw Error('BAD_SHAPE');
}
function text(s,max){
  if(typeof s!=='string'||!s.isWellFormed()||s.includes('\0')||Buffer.byteLength(s)>max) throw Error('BAD_TEXT');
  return s;
}
// Trusted transport must independently enforce endpoint, authentication, deadlines and wire limits.
async function compileRun(request,send,target='linux-x64'){
  if(!['linux-x64','windows-x64'].includes(target)) throw Error('UNSUPPORTED_TARGET');
  exact(request,['command','source']);
  if(request.command!=='CompileRun'||!text(request.source,32768).trim()) throw Error('BAD_REQUEST');
  if(typeof send!=='function') throw Error('NODE_NOT_CONFIGURED');
  const id=randomUUID();
  const r=await send({version:1,id,target,source:request.source});
  exact(r,['version','id','target','state','exitCode','stdout','stderr']);
  if(r.version!==1||r.id!==id||r.target!==target) throw Error('WRONG_REPLY');
  const {state,exitCode}=r;
  if(!['compile_error','exited','timeout','runtime_error','limit','node_error'].includes(state)) throw Error('BAD_STATE');
  if(state==='exited'?(!Number.isInteger(exitCode)||exitCode<0||exitCode>255):exitCode!==null) throw Error('BAD_EXIT');
  return {id,target,state,exitCode,stdout:text(r.stdout,16384),stderr:text(r.stderr,16384),proof:'NOT_RUN'};
}
module.exports={compileRun};
