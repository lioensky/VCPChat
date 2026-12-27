const test = require('node:test');
const assert = require('node:assert/strict');
const { createClock, covered } = require('../Desktopmodules/core/residency');
test('100 generations: no stale callbacks or timer history', () => {
    const jobs = new Map(); let seq = 0, calls = 0;
    const add = fn => (jobs.set(++seq, fn), seq), del = id => jobs.delete(id);
    const env = {setTimeout:add, clearTimeout:del, requestAnimationFrame:add, cancelAnimationFrame:del, performance:{now:()=>0}};
    for (let i=0;i<100;i++) {
        const c = createClock(env);
        for(let j=0;j<100;j++) { c.setTimeout(()=>calls++); const fn=jobs.get(seq); del(seq); fn(); }
        assert.equal(c.size,0);
        c.requestAnimationFrame(()=>calls++); c.setInterval(()=>calls++,1000);
        const stale = [...jobs.values()]; c.pause(true); assert.equal(jobs.size,0);
        c.pause(false); c.pause(false); assert.equal(jobs.size,2);
        stale.forEach(fn=>fn()); c.dispose(); c.setTimeout(()=>calls++);
        assert.equal(jobs.size,0);
    }
    assert.equal(calls,10000);
});
test('union, overlap, one pixel gap and invalid bounds',()=>{
    const w=[0,0,100,100];
    assert.ok(covered(w,[[0,0,60,100],[50,0,100,100]]));
    assert.ok(!covered(w,[[0,0,60,100],[61,0,100,100]]));
    assert.ok(!covered(w,[[0,0,60,100],[0,0,60,100]]));
    assert.ok(!covered([0,0,0,0],[w]));
});