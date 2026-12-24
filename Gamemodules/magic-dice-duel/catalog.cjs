'use strict';
const tiers=['','蓝','紫','橙'];
const catalog=[
 [3,'wild','万象','1可作任意点参与组合，不改物理点'],
 [3,'nova','新星','6可单计600基础分，也能参与组合'],
 [3,'prism','棱镜','首投及连击首投复制最优他骰，优先对子/三同，其次1或5'],
 [3,'lone','孤狼','投掷≤2骰必出1或5；剩2骰入池+240，独骰+680'],
 [3,'phoenix','不死鸟','每回合一次，在桌空投时免爆，变1入池+380并立即结算'],
 [3,'kronos','时计','首投起每投2/3/4自动加一点；入池+120×回合内投次，最高600'],
 [3,'sovereign','君王','参与三同及以上时该组合+50%'],
 [3,'odyssey','漫游','参与四连顺计550；参与五/六连顺额外+450'],
 [3,'reaper','收割者','入池时敌人半血及以下则本批+45%，否则+200'],
 [3,'aegis','圣盾','入池盾150疗90；结算时按最终盾35%反击'],
 [2,'wind','奇风','参与投掷时全体奇数权重60%，不叠加'],
 [2,'cycle','轮转','重投点数+1，6回1；轮转至1或5入池+250'],
 [2,'twins','双生','与同点骰组成对子计250'],
 [2,'triple','三叶','仅出135；参与三同及以上+240'],
 [2,'hunt','围猎','同批≥3骰且基础分≥300，入池+240'],
 [2,'mirror','镜像','落地45%复制其他骰众数，并列优先1再取最大'],
 [2,'vampire','血契','入池+80，激活本回合15%吸血，上限450不叠加'],
 [2,'cascade','瀑布','参与清桌触发连击+650；已有连击后入池+180'],
 [2,'gambler','赌徒','仅出1246；1入池+240，6参与≥3骰组合+300'],
 [2,'anchor','锚点','首投非1/5改1，首投入池+40'],
 [2,'amplify','增幅','入池批次基础分+25%，不叠加'],
 [2,'counter','蓄势','入池时血量落后+320伤害，否则盾200'],
 [1,'sharp','锐利','1或5入池+130'],[1,'change','变幻','重投不重复上次点数，自身第2投起入池+150'],
 [1,'heal','生命','入池积累140治疗，空投清空'],[1,'fang','狼牙','单独入池+230'],
 [1,'spark','余烬','本回合自身每多投一次入池+100，上限400'],[1,'iron','铁壁','每颗每回合首次入池盾150'],
 [1,'nimble','灵巧','仅出1至5；1或5入池+100'],[1,'heavy','重锤','456权重翻倍，以456入池+160'],
 [1,'echo','回响','同批有重复点数时入池+160'],[1,'step','阶梯','同批有相邻点数时入池+210'],
 [1,'ember_guard','余温','在组即生效，空投保留35%伤害，不叠加，与霜降合计上限60%'],
 [1,'greedy','贪婪','已有连击后入池+380'],[1,'breeze','微风','入池后仍余≥2骰+170'],
 [1,'lucky7','幸运星','同批基础分≥500时入池+170']
].map(([tier,id,name,effect])=>({tier,id,name,effect}));
const index=new Map(catalog.flatMap(d=>[[d.id,d],[d.name,d]]));
function queryDice({tier,query='',full}){
 const t=tier==null?0:tiers.indexOf(tier);
 if(tier!=null&&t<1)throw Error('tier 仅支持橙、紫、蓝');
 const key=String(query).trim().toLowerCase();
 const rows=catalog.filter(d=>(!t||d.tier===t)&&(!key||(index.has(key)?index.get(key)===d:[d.id,d.name,d.effect].some(v=>v.includes(key)))));
 const detail=key||full===true||full==='true';
 return rows.length?'魔骰库（经典 / 构筑）\n'+rows.map(d=>tiers[d.tier]+' '+d.id+' '+d.name+(detail?' · '+d.effect:'')).join('\n'):'无匹配骰子';
}
function validateDeck(input){
 const ids=typeof input==='string'?input.trim().split(/[,，\s]+/):input;
 if(!Array.isArray(ids)||ids.length!==6)throw Error('需要6颗骰子');
 const counts=new Map(),remaining=[0,3,2,1];
 const dice=Array.from(ids,key=>{
  const d=typeof key==='string'&&index.get(key.trim().toLowerCase());
  if(!d)throw Error('未知骰子，请 QueryDice');
  if(--remaining[d.tier]<0)throw Error('配比必须为1橙2紫3蓝');
  const n=(counts.get(d.id)||0)+1;
  if(n>(d.tier===1?2:1))throw Error(d.name+' 超过同名上限');
  counts.set(d.id,n);return d.id;
 });
 return dice;
}
function deal(r=require('node:crypto').randomInt){
 const ids=[];
 for(const tier of [3,2,2,1,1,1]){
  const pool=catalog.filter(d=>d.tier===tier&&ids.filter(id=>id===d.id).length<(tier===1?2:1));
  ids.push(pool[r(pool.length)].id);
 }
 return {dice:ids};
}
module.exports={deal,catalog,queryDice,validateDeck};
