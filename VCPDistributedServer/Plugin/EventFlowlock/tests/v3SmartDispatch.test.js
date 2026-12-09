'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {TaskScheduler,TASK_STATUSES}=require('../taskScheduler');
const {SmartRouter}=require('../smartRouter');
function setup({routingMode='jev',decision={valid:true,jevDecisionMs:7,decision:{action:'dispatch_next_seat',targetSeat:'reviewer',reasonCode:'ready_for_review'}},sensor={securityFence:{violated:false},tests:{executed:true,exitCode:0}}}={}){
 const scheduler=new TaskScheduler(); const task=scheduler.create({delegationId:'d1',agent:'worker',context:{workerAgent:'worker',topicId:'topic-1'},pipeline:{worker:'worker',reviewer:'reviewer'},maxRounds:5}); task.topicId='topic-1';
 const records=[]; const wakes=[]; const router=new SmartRouter({scheduler,routingMode,jev:async args=>{setup.lastJevArgs=args;return typeof decision==='function'?decision(args):decision;},realitySensor:{collect:async opts=>({...sensor,...opts})},blackbox:{append:async r=>{records.push(r);return r;}},enqueue:async()=>{},wakeCoordinator:async n=>wakes.push(n)});
 return {scheduler,task,router,records,wakes};
}
const receipt=(task,seq=1)=>({delegationId:task.delegationId,stepSeq:seq,receiptId:`r${seq}`});
test('无状态牌自然语言交卷按结构决策派发',async()=>{const x=setup(); const result=await x.router.handleReceipt(x.task.taskId,'实现已经完成，测试通过。',{...receipt(x.task),realitySnapshot:{securityFence:{violated:false},tests:{executed:true,exitCode:0}}});assert.equal(result.toAgent,'reviewer');assert.equal(x.task.status,TASK_STATUSES.QUEUED);});
test('routingMode 支持 jev/rules 一键切换，rules 依赖实景',async()=>{const x=setup({routingMode:'rules'});assert.equal(x.router.setRoutingMode('jev'),'jev');assert.equal(x.router.setRoutingMode('rules'),'rules');const result=await x.router.handleReceipt(x.task.taskId,'交卷',{...receipt(x.task),realitySnapshot:{securityFence:{violated:false},tests:{executed:true,exitCode:1}}});assert.equal(result.toAgent,'worker');assert.equal(x.records.some(r=>r.decisionSource==='rules'),true);});
test('JEV 请求故障立即熔断并唤醒总控',async()=>{const x=setup({decision:{valid:false,kind:'timeout',error:'JEV timeout',jevDecisionMs:11}});const r=await x.router.handleReceipt(x.task.taskId,'交卷',{...receipt(x.task),realitySnapshot:{securityFence:{violated:false}}});assert.equal(r.status,TASK_STATUSES.FUSED);assert.equal(x.wakes.length,1);});
test('连续两次非法决策熔断，合法决策会清零，且黑匣子真实落盘数字型 jevDecisionMs',async()=>{
  const os=require('node:os'); const path=require('node:path'); const fs=require('node:fs/promises'); const {RsiBlackbox}=require('../rsiBlackbox');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'ef-v3-bb-'));
  const blackbox=new RsiBlackbox({directory:dir});
  const seq=[
    {valid:false,kind:'invalid_decision',error:'invalid_decision',jevDecisionMs:14},
    {valid:true,jevDecisionMs:21,decision:{action:'dispatch_next_seat',targetSeat:'reviewer',reasonCode:'ready_for_review'}},
    {valid:false,kind:'invalid_decision',error:'invalid_decision',jevDecisionMs:16},
    {valid:false,kind:'invalid_decision',error:'invalid_decision',jevDecisionMs:19}
  ];
  let idx=0;
  const x=setup({decision:()=>seq[idx++]});
  x.router.blackbox=blackbox;
  await x.router.handleReceipt(x.task.taskId,'first invalid',{...receipt(x.task,1),realitySnapshot:{securityFence:{violated:false}}});
  assert.equal(x.task.consecutiveInvalidJevDecisions,1);
  assert.equal(x.task.status,TASK_STATUSES.RUNNING);
  await x.router.handleReceipt(x.task.taskId,'valid resets counter',{...receipt(x.task,2),realitySnapshot:{securityFence:{violated:false}}});
  assert.equal(x.task.consecutiveInvalidJevDecisions,0);
  x.task.status=TASK_STATUSES.RUNNING;
  await x.router.handleReceipt(x.task.taskId,'second invalid',{...receipt(x.task,3),realitySnapshot:{securityFence:{violated:false}}});
  assert.equal(x.task.consecutiveInvalidJevDecisions,1);
  assert.equal(x.wakes.length,0);
  const r=await x.router.handleReceipt(x.task.taskId,'third consecutive invalid -> fuse',{...receipt(x.task,4),realitySnapshot:{securityFence:{violated:false}}});
  assert.equal(r.status,TASK_STATUSES.FUSED);
  assert.equal(x.task.consecutiveInvalidJevDecisions,2);
  assert.equal(x.wakes.length,1);
  const file=path.join(dir,`blackbox-${new Date().toISOString().slice(0,10)}.jsonl`);
  const rows=(await fs.readFile(file,'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(rows.length,4);
  assert.deepEqual(rows.map(row=>row.jevDecisionMs),[14,21,16,19]);
  assert.ok(rows.every(row=>typeof row.jevDecisionMs==='number'));
});
test('topicId 下自然语言人类干预注入快照并记黑匣子',async()=>{const x=setup({decision:{valid:true,jevDecisionMs:9,decision:{action:'return_to_worker',targetSeat:'worker',reasonCode:'human_redirect'}}});const r=await x.router.handleHumanIntervention('请先修复边界条件',{topicId:'topic-1',at:123});assert.equal(r.toAgent,'worker');assert.equal(setup.lastJevArgs.humanIntervention.text,'请先修复边界条件');assert.ok(x.records.some(v=>v.eventType==='human_takeover'&&v.jevDecisionMs===9));});
test('安全围栏、默认五轮和任务超时均在调用 JEV 前熔断',async()=>{let calls=0;const invalid={valid:true,decision:{action:'dispatch_next_seat',targetSeat:'reviewer',reasonCode:'ready_for_review'}};const fence=setup({decision:async()=>{calls++;return invalid;},sensor:{securityFence:{violated:true}}});let r=await fence.router.handleReceipt(fence.task.taskId,'改了内核',{...receipt(fence.task),realitySnapshot:{securityFence:{violated:true}}});assert.equal(r.status,TASK_STATUSES.FUSED);assert.equal(calls,0);const rounds=setup({decision:async()=>{calls++;return invalid;}});rounds.task.roundCount=6;r=await rounds.router.handleReceipt(rounds.task.taskId,'第六轮',{...receipt(rounds.task),realitySnapshot:{securityFence:{violated:false}}});assert.equal(r.status,TASK_STATUSES.FUSED);const timeout=setup({decision:async()=>{calls++;return invalid;}});timeout.router.taskTimeoutMs=1;timeout.task.createdAt=Date.now()-10;r=await timeout.router.handleReceipt(timeout.task.taskId,'超时',{...receipt(timeout.task),realitySnapshot:{securityFence:{violated:false}}});assert.equal(r.status,TASK_STATUSES.FUSED);assert.equal(calls,0);});
test('人类接管暂停期间并发提交回执被 task_paused 拦截，避免重复派发',async()=>{
  let jevCalls=0, dispatches=0;
  const x=setup({decision:async()=>{jevCalls++; await new Promise(r=>setTimeout(r,30)); return {valid:true,jevDecisionMs:30,decision:{action:'return_to_worker',targetSeat:'worker',reasonCode:'human_redirect'}};}});
  x.router.enqueue=async()=>{dispatches++;};
  const takeoverPromise=x.router.handleHumanIntervention('先停一下改边界',{topicId:'topic-1',at:456});
  await new Promise(r=>setTimeout(r,5));
  assert.equal(x.task.paused,true);
  const concurrent=await x.router.handleReceipt(x.task.taskId,'并发交卷',{...receipt(x.task,1),realitySnapshot:{securityFence:{violated:false}}});
  assert.equal(concurrent.accepted,false);
  assert.equal(concurrent.reason,'task_paused');
  const takeoverResult=await takeoverPromise;
  assert.equal(takeoverResult.toAgent,'worker');
  assert.equal(x.task.paused,false);
  assert.equal(jevCalls,1);
  assert.equal(dispatches,1);
});
