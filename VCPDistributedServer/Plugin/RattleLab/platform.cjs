'use strict';
function detect(host=process) {
  const {platform,arch}=host;
  const x64=arch==='x64';
  const win04=x64 && platform==='win32';
  const route=win04?'windowsDll':x64 && platform==='linux'?'local':null;
  return Object.freeze({platform,arch,win04,route});
}
function askPlatform(host=process,transports={}) {
  const p=detect(host);
  const send=p.route && Object.hasOwn(transports,p.route) && typeof transports[p.route]==='function' ? transports[p.route] : undefined;
  return {report:{...p,buildHost:p.route?'linux-x64':null,target:p.win04?'windows-x64':p.route?'linux-x64':null,configured:!!send,health:'NOT_CHECKED'},send};
}
module.exports={detect,askPlatform};
if(require.main===module) console.log(JSON.stringify(detect()));
