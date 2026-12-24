const test=require('node:test'),assert=require('node:assert/strict');
const {simulate}=require('../Gamemodules/magic-dice-duel/physics.cjs');
test('Ammo trajectories: independently raycast all six target faces',async()=>{
 const T=await import('../vendor/three.module.js');
 const cube=new T.Mesh(new T.BoxGeometry(),Array.from({length:6},()=>new T.MeshBasicMaterial()));
 const {geometry,themes}=await import('../Gamemodules/magic-dice-duel/art.js');
 const models=themes.map(t=>require('../Dicemodules/assets/dice-box/themes/'+t+'/smoothDice.json'));
 for(const model of models)assert.deepEqual(model.meshes.find(x=>x.name==='d6'),models[0].meshes.find(x=>x.name==='d6'));
 const mesh=new T.Mesh(geometry(models[0]));
 // Centers of the printed 1..6 in the smooth D6 atlas, bottom-left UV origin.
 const centers=[null,[.231,.2285],[.382,.0795],[.382,.229],[.08,.0765],[.231,.0785],[.08,.2275]];
 let attempts=0,count=0;const times=[];
 for(let k=0;k<24;k++){
  const faces=Array.from({length:k<12?6:1+k%6},(_,i)=>k<6?k+1:1+(i+k)%6);
  let paths;
  for(let j=0;j<4&&!paths;j++){
   const start=performance.now();attempts++;
   try{paths=await simulate(faces)}catch(e){if(e.message!=='Unstable landing')throw e}
   times.push(performance.now()-start);
  }
  assert.ok(paths);assert.equal(paths.length,faces.length);
  paths.forEach((path,i)=>{
   assert.ok(path.length>2&&path.every(p=>p.length===7&&p.every(Number.isFinite)));
   const p=path.at(-1);cube.position.fromArray(p);cube.quaternion.fromArray(p,3);cube.updateMatrixWorld();
   const ray=new T.Raycaster(cube.position.clone().add(new T.Vector3(0,3,0)),new T.Vector3(0,-1,0));
   assert.equal([3,4,1,6,2,5][ray.intersectObject(cube)[0].face.materialIndex],faces[i]);count++;
   mesh.position.copy(cube.position);mesh.quaternion.copy(cube.quaternion);mesh.updateMatrixWorld();
   const hit=ray.intersectObject(mesh)[0];
   assert.ok(hit && hit.uv.distanceTo(new T.Vector2(...centers[faces[i]]))<.025,'rounded die UV mismatch: '+faces[i]);
  });
 }
 console.log({count,attempts,median:times.sort((a,b)=>a-b)[Math.floor(attempts/2)],max:times.at(-1)});
});