const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {createScholarTasks}=require('../modules/scholar/tasks');
const {createScholarDispatch}=require('../modules/scholar/taskDispatch');
const {createTaskApi}=require('../modules/scholar/taskApi');
test('超时先封卷，再用同一 requestId 中止；迟到回复不可修改任务',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'scholar-expire-'));let chatId,interruptId,ticket;
 const prepareDispatch=createScholarDispatch({readAgent:async()=>({model:'fixture'}),readSettings:async()=>({vcpServerUrl:'https://fixture.invalid'}),resolveConversationContext:async()=>({success:true,rules:[]}),transport:()=>({
  interrupt:async id=>{interruptId=id;return {success:true};},send:async(signal,url,key,messages,model,id)=>{
   chatId=id;ticket=JSON.stringify(messages).match(/taskId：([^\\\s"]+)/)[1];return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true}));}
 })});
 const service=createScholarTasks({root,timeoutMs:50,prepareDispatch,listAgents:async()=>[{id:'a',name:'Agent'}],getLibrary:async()=>({get:id=>({record:{title:id}})})});const api=createTaskApi(service);
 try{await api.request('setTaskSettings',{radarAgentId:null,compareAgentId:'a'});const ref=await api.request('startComparison',{paperIds:['x','y'],dimensions:['z'],mode:'abstract'});
 let job;for(let n=0;n<100;n++){job=await api.request('getTask',ref);if(job.interruptStatus==='accepted')break;await new Promise(r=>setTimeout(r,20));}
 assert.equal(job.status,'timeout');assert.equal(job.interruptStatus,'accepted');assert.ok(chatId);assert.equal(chatId,interruptId);await assert.rejects(service.submit({taskId:ticket,result:{}}),/task_expired/);
 }finally{service.close();await fs.rm(root,{recursive:true,force:true});}
});