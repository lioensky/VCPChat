const test = require('node:test');
const assert = require('node:assert/strict');
const navigate = require('../navigateIntent');
const args = {hwnd:123, objective:'settings', acceptance:'settings visible', waitMs:100, maxSteps:2};
function run(extra, script) {
    let posts=0;
    const worker = async req => {
        if (req.token) {posts++; return {clicked:true};}
        return {jpeg:'abc', window:[123], token:'token', items:{1:{label:'settings'}}, thumb:[1]};
    };
    const decide = async (state,q,opts) => {
        assert.equal(opts.screenImage,'abc');
        const [choice,ok,loading=0] = script(state,q.action.criteria);
        return {answers:{action:{choice},accepted:{noul:ok},loading:{noul:loading},unsafe:{noul:0}}};
    };
    return navigate({...args,...extra}, worker, {decide}).then(r=>({...r,posts}));
}
test('preview never clicks',async()=>{
    const r = await run({},()=>['c1',0]); assert.equal(r.reason,'preview'); assert.equal(r.posts,0);
});
test('unchanged image after posting suppresses click and includes history',async()=>{
    const r = await run({execute:true,maxSteps:3},(s,c)=>{
        if (!s.history.length) return ['c1',0];
        assert.equal(s.history[0].result,'posted'); assert.ok(!c.c1);return ['stop',0];
    });assert.equal(r.reason,'handoff');assert.equal(r.posts,1);
});
test('done requires independent evidence',async()=>{
    assert.equal((await run({},()=>['done',.1])).completed,false);
    assert.equal((await run({},()=>['done',.98])).completed,true);
});
test('loading and final budget prevent posting',async()=>{
    const r = await run({execute:true},(s,c)=>[c.c1?'c1':'wait',0,.99]);
    assert.equal(r.reason,'budget');assert.equal(r.posts,0);assert.equal(r.rounds,2);
});
test('invalid frame option rejected',async()=>assert.equal((await run({execute:true},()=>['c2',0])).reason,'invalid_answer'));
