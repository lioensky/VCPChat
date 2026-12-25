'use strict';
const {askPlatform}=require('./platform.cjs');
const {compileRun}=require('./source.cjs');
async function dispatch(q,{host=process,transports={}}={}) {
  if(!q || typeof q!=='object' || Array.isArray(q)) throw Error('BAD_REQUEST');
  const {report,send}=askPlatform(host,transports);
  const cmd=q.command ?? (Object.hasOwn(q,'source') && !Object.hasOwn(q,'command')?'CompileRun':null);
  if(cmd==='Platform') {
    if(Object.keys(q).length!==1) throw Error('UNKNOWN_FIELD');
    return report;
  }
  if(cmd==='CompileRun') {
    if(!report.route) throw Error('UNSUPPORTED_HOST');
    return compileRun({...q,command:cmd},send,report.target);
  }
  if(cmd!=='Status' && cmd!=='Run' && cmd!=='Verify') throw Error('UNKNOWN_COMMAND');
  if(Buffer.byteLength(JSON.stringify(q))>4096) throw Error('REQUEST_TOO_LARGE');
  return require('./index.cjs').main(q);
}
async function readRequest(stream){
  const parts=[]; let size=0;
  for await(const chunk of stream){
    if((size+=chunk.length)>204800) throw Error('REQUEST_TOO_LARGE');
    parts.push(chunk);
  }
  try { return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts))); }
  catch { throw Error('INVALID_JSON'); }
}
module.exports={dispatch,readRequest};
if(require.main===module) readRequest(process.stdin).then(q=>dispatch(q,{transports:process.env.RATTLELAB_TRUSTED_SDK?require('./local.cjs'):{}})).then(
  result=>console.log(JSON.stringify({status:'success',result})),
  e=>console.log(JSON.stringify({status:'error',error:e instanceof SyntaxError?'INVALID_JSON':e.message,proof:'NOT_RUN'}))
);
