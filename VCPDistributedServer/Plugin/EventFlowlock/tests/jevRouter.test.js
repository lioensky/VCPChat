'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {decide,buildPayload}=require('../jevRouter');
const task={goal:'ship feature',agent:'worker',currentWorker:'worker',totalTurns:2,maxRounds:5,context:{availableSeats:['reviewer'],history:['SECRET-LONG-CHAT']},pipeline:{worker:'worker'}};
const valid={answers:{route_action:{choice:'dispatch_next_seat'},target_seat:{choice:'reviewer'},reason_code:{choice:'ready_for_review'}}};
test('System-1 请求使用 choice 且 state 不包含冗长对话历史',()=>{
 const payload=buildPayload(task,{tests:{exitCode:0}});
 assert.deepEqual(Object.keys(payload.state),['task_goal','current_seat','round','max_rounds','available_seats','reality_snapshot','human_intervention']);
 assert.equal(JSON.stringify(payload).includes('SECRET-LONG-CHAT'),false);
 assert.equal(payload.questions.route_action.type,'choice');
 assert.ok(Object.hasOwn(payload.questions.target_seat.criteria,'reviewer'));
 assert.equal(typeof payload.questions.route_action.instructions,'string');
});
test('JEV 返回严格验证并记录真实毫秒耗时',async()=>{
 const result=await decide({task,config:{url:'https://example.invalid',apiKey:'never-log'},fetcher:async(_url,options)=>{const body=JSON.parse(options.body); assert.equal(body.model,'vllm-sr/d3-ultra'); return {ok:true,json:async()=>valid};}});
 assert.equal(result.valid,true); assert.equal(typeof result.jevDecisionMs,'number'); assert.ok(result.jevDecisionMs>=0);
});
test('非法 choice 返回 invalid_decision',async()=>{
 const result=await decide({task,config:{url:'https://example.invalid'},fetcher:async()=>({ok:true,json:async()=>({answers:{route_action:{choice:'[NEXT]'},target_seat:{choice:'attacker'},reason_code:{choice:'x'}}})})});
 assert.equal(result.valid,false); assert.equal(result.kind,'invalid_decision'); assert.equal(result.error,'invalid_decision');
});
test('硬超时与网络错误无密钥报错',async()=>{
 const timed=await decide({task,timeoutMs:5,config:{url:'https://example.invalid',apiKey:'secret'},fetcher:(_u,{signal})=>new Promise((resolve,reject)=>signal.addEventListener('abort',()=>{const e=new Error('secret');e.name='AbortError';reject(e);}))});
 assert.equal(timed.kind,'timeout'); assert.equal(timed.error.includes('secret'),false);
 const failed=await decide({task,config:{url:'https://example.invalid'},fetcher:async()=>{throw new Error('private detail');}});
 assert.equal(failed.kind,'request_error'); assert.equal(failed.error.includes('private detail'),false);
});
