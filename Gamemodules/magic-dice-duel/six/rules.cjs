'use strict';
const {axes, field, table, catalog} = require('./content.cjs');
const attacks = x => table.votes[x] === '攻';
const sum = ds => ds.reduce((a,b) => a+b,0);
function check(order) {
  if (typeof order !== 'string' || order.length !== axes.length || ![...axes].every(x => order.includes(x)))
    throw Error(`蛊序必须是${axes}各一次`);
}
function formation(order) {
  check(order);
  const front = order.slice(0,3);
  const votes = [...front].filter(attacks).length;
  return {order,front,votes,attack:votes > front.length/2};
}
function facts(order,dice) {
  const front = dice.slice(0,3), back = dice.slice(3);
  const [i,j,k] = [0,1,2].sort((a,b) => dice[b]-dice[a] || a-b);
  const top = [i,j,k].filter(n => dice[n]===dice[i]).map(n => order[n]);
  return {...formation(order),dice,back,sum:sum(dice),main:order[i],aux:order[j],top,
    share:x => top.includes(x) ? 1/top.length : 0,
    repeat:new Set(front).size < 3, run:dice[i]-dice[j]===1 && dice[j]-dice[k]===1,
    balanced:sum(front)===sum(back),middleEqual:dice[2]===dice[3],distinct:new Set(dice).size,
    mainAttack:attacks(order[i]),oddBack:back.filter(d => d%2).length};
}

// Only these predicates are knowable before rolling. A preview is not a trigger.
const early = {
  set:(f,v) => [...v].every(x => f.front.includes(x)),
  middle:(f,v) => f.order.slice(2,4)===v, first:(f,v) => f.order[0]===v,
  attack:(f,v) => f.attack===v, frontAxis:(f,v) => f.front.includes(v),
  backAxis:(f,v) => f.order.slice(3).includes(v)
};
const tests = {...early,
  top:(f,v) => f.top.includes(v), any:(f,v) => f.dice.some(d => v.includes(d)),
  frontFace:(f,v) => f.dice.slice(0,3).includes(v), firstMin:(f,v) => f.dice[0]>=v,
  lastMax:(f,v) => f.dice[5]<=v, backMin:(f,v) => sum(f.back)>=v,
  axisMin:(f,[x,n]) => f.dice[f.order.indexOf(x)]>=n,
  frontFaceOrSum:(f,{face,axes:pair,min}) => {
    const indices = [...pair].map(x => f.front.indexOf(x));
    return f.dice.slice(0,3).includes(face) ||
      (indices.every(i => i>=0) && sum(indices.map(i => f.dice[i]))>=min);
  }
};
for (const key of ['main','aux','against','changed','repeat','run','mainAttack','distinct','balanced','middleEqual'])
  tests[key] = (f,v) => f[key]===v;
const modifiers = ['boost','guard','counter','ward','heal'];
const phases = {order:['target'],roll:['axis','weights'],fatal:['survive','ghostMark','retreat'],
  battle:[...modifiers,'state','extraDie','amplifier','bonus','unlock','chance','dot','ticks','clear','cleanse','weaken','share','pact','ambush','sanction','mirrorCounter','mirrorDie']};
function validate(rule) {
  const {phase='battle',when={},effect:e,name} = rule;
  const known = phase==='battle' ? tests : early;
  const keys = Object.keys(e);
  const c = e.cleanse;
  if (c !== undefined && (typeof c?.axes !== 'string' || c.axes.length !== 2 || new Set(c.axes).size !== 2 ||
      ![...c.axes].every(x => when.set?.includes(x)) || !Number.isInteger(c.min) || c.min<2 || c.min>12 ||
      !Number.isSafeInteger(c.halfWard) || c.halfWard<0)) throw Error(`无效规则: ${name}`);
  const alt = when.frontFaceOrSum;
  const validRate = v => Number.isSafeInteger(v.rounds) && v.rounds>0 && Number.isFinite(v.ratio) && v.ratio>=0;
  if ((alt!==undefined && (!Number.isInteger(alt?.face) || alt.face<1 || alt.face>6 ||
      typeof alt.axes!=='string' || new Set(alt.axes).size!==2 || alt.axes.length!==2 ||
      ![...alt.axes].every(x => axes.includes(x)) || !Number.isInteger(alt.min))) ||
      (e.pact && !validRate(e.pact)) || (e.ambush && (!validRate(e.ambush) || ![...axes].includes(e.ambush.axis))))
    throw Error(`无效规则: ${name}`);
  if (!Object.hasOwn(phases,phase) || !keys.length || keys.some(k => !phases[phase].includes(k)) ||
      Object.keys(when).some(k => !Object.hasOwn(known,k)) ||
      (when.set && (when.set.length!==3 || new Set(when.set).size!==3 || [...when.set].some(x => !axes.includes(x)))) ||
      (phase==='order' && ![0,1].includes(e.target)) || (e.state && !Object.hasOwn(table.states,e.state)) ||
      (phase==='roll' && (!axes.includes(e.axis) || e.weights?.length!==6 || !e.weights.every(n => Number.isSafeInteger(n)&&n>=0) || !sum(e.weights))))
    throw Error(`无效规则: ${name}`);
}
for (const rule of [...table.base,...catalog.values()]) validate(rule);
function matches(rule,f,preview=false) {
  return Object.entries(rule.when || {}).every(([k,v]) =>
    (preview && !Object.hasOwn(early,k)) || tests[k](f,v));
}
function* entries(p,phase) {
  for (const rule of table.base) if ((rule.phase || 'battle')===phase) yield {rule};
  for (const card of p.build) {
    const rule = catalog.get(card.name);
    if ((rule.phase || 'battle')===phase) yield {rule,card};
  }
}
function plan(p,order) {
  const f = formation(order), candidates = [];
  let target = null;
  for (const {rule,card} of entries(p,'order'))
    if (card?.left!==0 && matches(rule,f)) target = rule.effect.target;
  for (const {rule,card} of entries(p,'battle')) {
    if (card?.left===0 || !rule.when?.set || !matches(rule,f,true)) continue;
    const pending = Object.entries(rule.when).filter(([k]) => !Object.hasOwn(early,k));
    candidates.push({...rule,pending:Object.fromEntries(pending)});
  }
  return {f,target,candidates};
}
function roll(p,order,rng) {
  const f = formation(order), weights = new Map();
  for (const {rule,card} of entries(p,'roll')) {
    if (card?.left===0 || !matches(rule,f)) continue;
    const {axis,weights:w} = rule.effect, prev = weights.get(axis);
    weights.set(axis,prev ? w.map((n,i) => n*prev[i]) : w);
  }
  return [...order].map(x => {
    const w = weights.get(x);
    if (!w) return rng(6)+1;
    const n = sum(w);
    if (!Number.isSafeInteger(n) || !n) throw Error(`骰面权重冲突: ${x}`);
    let t = rng(n);
    return w.findIndex(v => (t-=v)<0)+1;
  });
}
function select(p,target) {
  if (target===null || target===p.active || !p.roles[target].hp) return false;
  p.field = {...field(p.roles[p.active],p.roles[target]),left:table.fields.duration};
  p.active = target;
  return true;
}
function add(out,e,n=1) {
  for (const key of modifiers) if (e[key]) out[key] += e[key]*n;
}
function consume(card) {
  if (card && card.left!==null) card.left--;
}
function effects(p,f,rng) {
  const out = {boost:0,guard:0,counter:0,ward:0,heal:0,notes:[],extra:0,states:[],weaken:0,ambush:null};
  if (f.attack && p.extraNext>0) {
    for (let n=0;n<p.extraNext;n++) out.extra += rng(6)+1;
    out.notes.push(`镜甲追骰+${p.extraNext}`);
    p.extraNext = 0;
  }
  if (p.sanction && p.sanction.left>0) {
    out.boost += p.sanction.boost;
    out.notes.push(`圣裁+${Math.round(p.sanction.boost*100)}%`);
  }
  for (const {rule,card} of entries(p,'battle')) {
    const e = rule.effect;
    const share = e.amplifier && f.attack ? f.share(e.amplifier) : 0;
    // Capacity is independent of this roll's trigger and can unlock after exhaustion.
    if (card && e.unlock && share===1 && !card.unlocked) {
      card.unlocked = true;
      card.left += e.unlock;
      out.notes.push(`${rule.name}上限+${e.unlock}`);
    }
    if (e.sanction && p.sanction && p.sanction.left>0) continue;
    if (card?.left===0 || !matches(rule,f) || (e.state && f.states?.[e.state])) continue;
    if (e.chance!==undefined) {
      const chance = Math.round(e.chance+(e.bonus||0)*share);
      out.notes.push(`${rule.name}${chance}%`);
      if (rng(100)>=chance) continue;
    }
    consume(card);
    if (e.sanction) {
      const step = p.sanctionStep || 0;
      if (step < e.sanction.length) {
        const boost = e.sanction[step], rounds = e.sanction.length - step;
        p.sanctionStep = step + 1;
        p.sanction = {boost, left:rounds};
        out.boost += boost;
        out.notes.push(`${rule.name}+${Math.round(boost*100)}%`);
      }
      continue;
    }
    if (e.mirrorCounter || e.mirrorDie) {
      if (f.against) {
        out.counter += e.mirrorCounter || 0;
        out.notes.push(rule.name);
      } else {
        p.extraNext = Math.min(1, (p.extraNext || 0) + (e.mirrorDie || 0));
        out.notes.push(`${rule.name}蓄骰`);
      }
      continue;
    }
    if (e.pact || e.ambush) {
      add(out,e);
      if (f.wasFullHp && e.ambush && f.front.includes(e.ambush.axis)) {
        out.ambush = e.ambush;
        out.notes.push(`${rule.name}·暗伏`);
      } else if (!f.wasFullHp && !f.attack && e.pact) {
        p.pact = Math.max(p.pact || 0, e.pact.rounds);
        p.pactRatio = e.pact.ratio;
        out.notes.push(`${rule.name}·悯心`);
      } else out.notes.push(rule.name);
      continue;
    }
    if (e.cleanse) {
      const {axes:pair,min,halfWard} = e.cleanse;
      const full = sum([...pair].map(x => f.dice[f.front.indexOf(x)])) >= min;
      if (full) out.clear = true;
      else out.ward += halfWard;
      out.notes.push(`${full?'全':'半'}${rule.name}`);
    } else out.notes.push(rule.name);
    add(out,e);
    if (e.state) out.states.push(e.state);
    if (e.dot) out.dot = {ratio:e.dot,left:e.ticks};
    if (e.clear) out.clear = true;
    if (e.weaken) out.weaken = Math.max(out.weaken,e.weaken*(e.share ? f.share(e.share) : 1));
    for (let n=0;n<e.extraDie;n++) out.extra += rng(6)+1;
  }
  if (p.field) {
    const [x,y] = p.field.key, e = table.fields.rows[x];
    const n = f.front.includes(y) ? table.fields.resonance : 1;
    add(out,e,n*(e.scale ? f[e.scale] : 1));
    out.notes.push(`${p.field.name}×${n}`);
  }
  return out;
}
function survive(p,f,notes) {
  const role = p.roles[p.active];
  for (const {rule,card} of entries(p,'fatal')) {
    if (card?.left===0 || !matches(rule,f)) continue;
    if (rule.effect.ghostMark && role.ghostMark) continue;
    consume(card);
    notes.push(rule.name);
    if (rule.effect.ghostMark) {
      role.ghostMark = true;
      notes.push('鬼印');
    }
    return {hp:rule.effect.survive, retreat:!!rule.effect.retreat};
  }
  return null;
}
module.exports = {formation,facts,check,roll,effects,select,plan,survive,validate};
