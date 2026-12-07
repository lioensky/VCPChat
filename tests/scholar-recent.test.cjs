const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sources } = require('../modules/scholar/sources');
const dates = { from:'2026-12-01', to:'2026-12-07', page:2 };
test('arXiv 分类和 UTC 提交时间窗按新到旧取第二页', async () => {
 const api = sources({fetcher: async url => {
  const p=url.searchParams; assert.equal(p.get('start'),'20'); assert.equal(p.get('sortBy'),'submittedDate'); assert.match(p.get('search_query'),/cat:cs.IR AND submittedDate:\[202612010000 TO 202612072359\]/);
  return new Response('<feed><entry><id>http://arxiv.org/abs/1706.03762v7</id><summary>two words</summary></entry></feed>');
 }}); assert.equal((await api.recent('arxiv',{...dates, category:'cs.IR'}))[0].abstract,'two words');
});
test('OpenAlex 领域分页；倒排摘要有序还原，不编造缺失摘要',async()=>{
 const api=sources({fetcher:async url=>{const p=url.searchParams; assert.equal(p.get('page'),'2');assert.equal(p.get('sort'),'publication_date:desc');assert.equal(p.get('filter'),'from_publication_date:2026-12-01,to_publication_date:2026-12-07,topics.id:T123');return Response.json({results:[{id:'W1',abstract_inverted_index:{second:[1],first:[0]}},{id:'W2'}]});}});
 assert.deepEqual((await api.recent('openalex',{...dates,topic:'T123'})).map(x=>x.abstract),['first second','']);
});
test('无领域或不合法日期不发请求', async()=>{ const api=sources({fetcher:()=>assert.fail()});await assert.rejects(api.recent('openalex',dates),/主题/);await assert.rejects(api.recent('arxiv',{...dates,from:'2026-02-30',category:'cs.IR'}),/范围/);});
test('聚变双源表单可保存，arXiv 按原分类构造查询', async () => {
 const fs=require('node:fs/promises'), os=require('node:os'), path=require('node:path');
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'scholar-rule-'));
 const service=require('../modules/scholar/tasks').createScholarTasks({root});
 const api=require('../modules/scholar/taskApi').createTaskApi(service);
 try {
  await api.request('saveSubscription',{name:'聚变发电',category:'physics.plasm-ph',term:'fusion energy',sources:['arxiv','openalex']});
  const [rule]=(await api.request('radarState')).subscriptions;
  assert.equal(rule.category,'physics.plasm-ph');
  await sources({fetcher:async url=>{assert.match(url.searchParams.get('search_query'),/^cat:physics\.plasm-ph AND /);return new Response('<feed/>');}}).recent('arxiv',{...dates,category:rule.category,term:rule.term});
 } finally {service.close();await fs.rm(root,{recursive:true,force:true});}
});