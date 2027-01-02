'use strict';

const table = require('./table.json');
const axes = '灯影杯石寂启'; // identity and field matrix coordinates, not vote order
const identities = [
  '纯灯 - 修女医师 火术士 审判长 灯启',
  '- 纯影 血黯 风术士 映魂 食梦',
  '水术士 野兽 纯杯 - 疫病 欲孽',
  '锻造师 商人 - 岩术士 制骨师 魔偶师',
  '通灵师 咒言 身凭 冰术士 纯寂 -',
  '预见 迷神 灵丝 雷术士 - 纯理'
].flatMap((row, i) => row.split(' ').map((name, j) => ({name, pair: axes[i] + axes[j]})))
  .filter(role => role.name !== '-');

// 行：退场辅灵性决定效果；列：入场主灵性决定共鸣条件。
const names = [
  '永昼 残照 圣泉 焚城 暮钟 破晓',
  '暗日 重镜 隐血 风眼 夜幕 梦径',
  '惊涛骇浪 猎场 丰潮 年轮 腐沼 红雨',
  '熔炉 关隘 地脉流转 群山 骨塔 巧夺天工',
  '引魂 回廊 寒泉 冰原 静海 断章',
  '天启 蜃楼 纺车 九天雷动 停摆 量化球'
];
const labels = {boost:'威力', guard:'减伤', heal:'回复', counter:'防御反击', ward:'侵蚀减免',
  attack:'攻击', against:'对手攻击', changed:'换人', main:'主', aux:'辅', mainAttack:'主攻票',
  set:'前排集合', top:'最高含', any:'任一骰命中', frontFace:'前三有', firstMin:'首骰≥', lastMax:'尾骰≤',
  repeat:'前三同点', run:'前三连续', distinct:'不同骰面数', balanced:'前后等和', middleEqual:'三四同点',
  backMin:'后三和≥', frontAxis:'前排含', backAxis:'后排含', axisMin:'指定蛊及下限', survive:'致命保留HP',
  ghostMark:'附加鬼印限1次', retreat:'切至后排',
  mirrorCounter:'对手攻击时反击+', mirrorDie:'双防时储骰（下次攻击释放，最多一枚）+',
  axis:'灵性', weights:'骰面权重', extraDie:'追加骰', chance:'概率%', bonus:'最高加成百分点', amplifier:'攻势增幅蛊', unlock:'独高追加次数'};
function describe(values = {}) {
  return Object.entries(values).map(([k,v]) => {
    if (k==='scale') return '按后三奇数个数倍增';
    if (k==='frontFaceOrSum') return `前三有${v.face}或前三${[...v.axes].join('+')}≥${v.min}`;
    if (k==='sanction') return v.map((n,i)=>`+${Math.round(n*100)}%持续${v.length-i}轮`).join(' → ');
    if (k==='pact') return `全队未满血且防御换人：悯心${v.rounds}轮，后台回复敌方直攻原始威力的${Math.round(100*v.ratio)}%（向上取整）`;
    if (k==='ambush') return `全队满血换人且前三含${v.axis}：暗伏，随后${v.rounds}轮投前敌方各受单角色生命上限的${Number((100*v.ratio).toFixed(3))}%（四舍五入）`;
    if (k==='cleanse') return `${[...v.axes].join('+')}≥${v.min}全清常规侵蚀和待跳暗伏，否则本轮常规侵蚀减免${v.halfWard}`;
    if (k==='state') {
      const s = table.states[v];
      return `${v}：双方直伤×${s.direct}，${s.rounds}轮`;
    }
    if (typeof v==='boolean') return (v?'':'非') + labels[k];
    return `${labels[k]||k}${k==='boost'?'+'+Math.round(v*100)+'%':v}`;
  }).join(' · ');
}
function field(from, to) {
  const [x,y] = [from.pair[1],to.pair[0]];
  return {key:x+y, name:names[axes.indexOf(x)].split(' ')[axes.indexOf(y)],
    text:`${describe(table.fields.rows[x])}；前排含${y}时×${table.fields.resonance}`};
}
const tiers = ['橙','紫','蓝'].map(t => table.build[t]);
const catalog = new Map(tiers.flat().map(rule => [rule.name,rule]));
if (catalog.size !== tiers.flat().length) throw Error('构筑名称重复');
function sample(pool, n, rng) {
  const left = [...pool];
  return Array.from({length:n}, () => left.splice(rng(left.length), 1)[0]);
}
function cardText(rule) {
  return [describe(rule.when),describe(rule.effect)].filter(Boolean).join(' → ');
}
function deal(hp, rng) {
  const roles = sample(identities, 2, rng).map(r => ({...r, hp:hp/2, ghostMark:false}));
  const build = tiers.flatMap((tier,i) => sample(tier,i+1,rng).map(rule => ({
    name:rule.name, tier:'橙紫蓝'[i], left:rule.uses ?? null,
    text:cardText(rule)
  })));
  return {roles, build, active:0, dots:[], preDots:[], weak:0, charge:0, field:null,
    pact:0, sanction:null, sanctionStep:0, extraNext:0};
}
module.exports = {axes, identities, field, deal, tiers, table, catalog, describe, cardText};
