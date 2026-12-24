'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {Worker,MessageChannel}=require('node:worker_threads');
const root=path.resolve(__dirname,'../..');
let source;
function load(){
  if(source)return source;
  const dist=path.join(root,'node_modules/@3d-dice/dice-box');
  if(require(path.join(dist,'package.json')).version!=='1.1.4')throw Error('DiceBox worker version changed');
  const code=fs.readFileSync(path.join(dist,'dist/dice-box.es.js'),'utf8');
  const worker=(code.match(/[A-Za-z0-9+/=]{10000,}/g)||[]).map(b=>Buffer.from(b,'base64').toString()).find(s=>s.includes('stepSimulation')&&s.includes('loadModels')&&s.includes('ammo.wasm.wasm'));
  if(!worker)throw Error('DiceBox physics worker unavailable');
  const assets=path.join(root,'Dicemodules/assets/dice-box');
  const wasm=fs.readFileSync(path.join(assets,'ammo/ammo.wasm.wasm'));
  const mesh=require(path.join(assets,'themes/default/default.json')).meshes.find(m=>m.name==='d6_collider');
  const extent=Math.max(...mesh.positions.map(Math.abs));
  const collider={name:mesh.name,id:mesh.id,positions:mesh.positions.map(x=>x/extent*.5),scaling:[1,1,1]};
  // The embedded worker expects a browser WorkerGlobalScope; expose only the local WASM asset.
  const script=`const {parentPort,workerData}=require('node:worker_threads');
  let clock=0; globalThis.self=globalThis;globalThis.location={href:'https://local/physics.js'};
  globalThis.importScripts=()=>{};globalThis.postMessage=m=>parentPort.postMessage(m);
  globalThis.fetch=async()=>new Response(workerData,{headers:{'Content-Type':'application/wasm'}});
  globalThis.Date=class extends Date{getTime(){return clock+=1000/90}};
  parentPort.on('message',data=>self.onmessage({data,ports:[data.port]}));
  ((process,require,module,exports,__filename,__dirname)=>{${worker}\n})();`;
  return source={script,wasm,collider};
}
// BoxGeometry material order +X,-X,+Y,-Y,+Z,-Z = 3,4,1,6,2,5.
const normals=[null,[0,1,0],[0,0,1],[1,0,0],[-1,0,0],[0,0,-1],[0,-1,0]];
function mul([x,y,z,w],[a,b,c,d]){return [w*a+x*d+y*c-z*b,w*b-x*c+y*d+z*a,w*c+x*b-y*a+z*d,w*d-x*a-y*b-z*c]}
function up([x,y,z,w]){return [2*(x*y+w*z),1-2*(x*x+z*z),2*(y*z-w*x)]}
function align(track,target){
  const axis=up(track.at(-1).slice(3));
  const top=normals.slice(1).map(n=>n.reduce((a,v,i)=>a+v*axis[i],0));
  const best=Math.max(...top);
  if(best<.985)throw Error('Unstable landing');
  const [a,b,c]=normals[target], [x,y,z]=normals[top.indexOf(best)+1];
  const q=[b*z-c*y,c*x-a*z,a*y-b*x,1+a*x+b*y+c*z];
  const len=Math.hypot(...q);
  const r=len?q.map(v=>v/len):[+!a,+!!a,0,0];
  return track.map(p=>[...p.slice(0,3),...mul(p.slice(3),r)]);
}
function simulate(targets){
  if(!targets.length||targets.length>6||targets.some(n=>!normals[n]))throw Error('Invalid faces');
  const {script,wasm,collider}=load();
  return new Promise((resolve,reject)=>{
    const w=new Worker(script,{eval:true,workerData:wasm});
    const {port1:p,port2}=new MessageChannel();
    const tracks=targets.map(()=>[]),done=new Set();let step=0,added=0;
    const timer=setTimeout(()=>finish(Error('roll timeout')),4000);
    function finish(error,result){clearTimeout(timer);p.close();w.terminate();error?reject(error):resolve(result)}
    w.on('error',finish);
    const add=()=>p.postMessage({action:'addDie',options:{sides:6,id:++added,meshName:'duel',newStartPoint:true}});
    w.once('message',()=>{
      w.postMessage({action:'connect',port:port2},[port2]);
      p.postMessage({action:'initBuffer',diceBuffer:new ArrayBuffer(256)});
      p.postMessage({action:'loadModels',options:{colliders:[collider],meshName:'duel'}});
      add();p.postMessage({action:'resumeSimulation'});
    });
    p.on('message',({diceBuffer})=>{
      try{
        const b=new Float32Array(diceBuffer);
        for(let i=1;i<=b[0]*8;i+=8){const id=b[i]-1;if(b[i+1]===-1)done.add(id);else tracks[id].push(Array.from(b.slice(i+1,i+8)))}
        if(done.size===targets.length)return finish(null,tracks.map((t,i)=>align(t,targets[i])));
        if(++step>640)throw Error('frame limit');
        if(step%7===0&&added<targets.length)add();
        p.postMessage({action:'stepSimulation',diceBuffer},[diceBuffer]);
      }catch(e){finish(e)}
    });
    w.postMessage({action:'init',width:1600,height:900,options:{origin:'https://local',assetPath:'/',scale:1,size:9.5,startingHeight:6,spinForce:3,throwForce:3,settleTimeout:4800}});
  });
}
module.exports={simulate,align};
