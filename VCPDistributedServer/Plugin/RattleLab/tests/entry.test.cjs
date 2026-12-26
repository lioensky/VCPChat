const test=require('node:test');
const assert=require('node:assert/strict');
const {dispatch}=require('../plugin-main.cjs');
const {inputs}=require('../win04.cjs');
const source='fn main()->u8 {55}';
for(const [platform,route,target] of [['win32','windowsDll','windows-x64'],['linux','local','linux-x64']]){
 const host={platform,arch:'x64'};
 test(platform+' routing',async()=>{
  const p=await dispatch({command:'Platform'},{host});
  assert.equal(p.route,route);assert.equal(p.target,target);
  await assert.rejects(dispatch({source},{host}),/NODE_NOT_CONFIGURED/);
  await assert.rejects(dispatch({source,target},{host}),/BAD_SHAPE/);
  const transports={[route]:({id,version,target})=>({id,version,target,state:'exited',exitCode:55,stdout:'',stderr:''})};
  assert.equal((await dispatch({source},{host,transports})).exitCode,55);
 });
}
test('fixed component limits',()=>{
 assert.throws(()=>inputs('pack',['256','0']),/INVALID_UINT/);
 assert.deepEqual(inputs('pack',['1','2']),['1','2']);
});
