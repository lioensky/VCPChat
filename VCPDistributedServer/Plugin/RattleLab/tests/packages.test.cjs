const test=require('node:test'),a=require('node:assert/strict');
const {plan}=require('../packages.cjs');
const dep='// @rattle-dep ';
test('plain program does not load crates',()=>a.deepEqual(plan('fn main()->u8 {0}'),{inputs:['app=main.rt,core'],mounts:[]}));
test('locked transitive dependency',()=>{
 const p=plan(dep+'labstats\r\n'+dep+'labstats = 1.0.0');
 a.deepEqual(p.inputs,['labmath=/packages/labmath.rt,core','labstats=/packages/labstats.rt,core,labmath','app=main.rt,core,labstats']);
 a.equal(p.mounts.length,6);
});
for(const s of ['../labmath','unknown','labmath = latest','labstats\n'+dep+'labmath = 2.0.0','labmath,other'])test('reject '+s,()=>a.throws(()=>plan(dep+s),/PACKAGE/));
