'use strict';
const {randomUUID, randomInt} = require('node:crypto');
const {deal,field,axes,table,describe} = require('./content.cjs');
const {facts,check,roll,effects,select,plan,survive} = require('./rules.cjs');
const {balance} = table;
function start(hp = 10000, agent = null, rng = randomInt) {
  if (![8000,10000,'8000','10000'].includes(hp)) throw Error('hp 仅支持 8000 或 10000');
  return {version:2,id:randomUUID(),maxHp:Number(hp),agent,round:1,result:null,
    players:[deal(hp,rng),deal(hp,rng)],orders:[null,null],states:{},history:[]};
}
const total = p => p.roles[0].hp+p.roles[1].hp;
function view(s,seat) {
  if (!s) return null;
  const {orders,agent,...state} = s;
  return {...state,seat,opponent:agent || '陪练',locked:orders.map(Boolean),own:orders[seat],
    players:s.players.map(p => ({...p,hp:total(p),fields:p.roles.map((to,i) => field(p.roles[1-i],to))}))};
}
const stance = f => f.attack ? '攻击' : '防御';
function preview(p,order) {
  const {f,target,candidates} = plan(p,order);
  const labels = candidates.map(({name,pending}) =>
    Object.keys(pending).length ? `${name}候选 · ${describe(pending)}` : name);
  const next = p.roles[target];
  if (next) labels.push(!next.hp ? '目标已阵亡' : target===p.active ? '留场' : `换至${next.name} · ${field(p.roles[p.active],next).name}`);
  return [stance(f),...labels].join(' / ');
}
function shuffle(rng) {
  const a = [...axes];
  for (let i=a.length-1;i>0;i--) {
    const j = rng(i+1);
    [a[i],a[j]] = [a[j],a[i]];
  }
  return a.join('');
}
// Sample legal plans without inspecting the opponent's locked order.
function bot(p,rng) {
  const preferAttack = rng(3)!==0;
  const swap = p.roles[1-p.active].hp-p.roles[p.active].hp > balance.switchGap;
  let best = -Infinity, choice;
  for (let i=0;i<24;i++) {
    const order = shuffle(rng);
    const {f,target,candidates} = plan(p,order);
    let score = rng(100) + (preferAttack===f.attack ? 90 : 0);
    if (swap && target===1-p.active) score += 240;
    for (const {effect} of candidates) {
      if (effect.clear && p.dots.length) score += 200;
      if (effect.state || effect.dot || effect.weaken) score += 35;
    }
    if (score>best) { best=score; choice=order; }
  }
  return choice;
}
function submit(state,seat,a,rng = randomInt) {
  if (!state || state.version!==2 || a.matchId!==state.id || Number(a.round)!==state.round || state.result!==null)
    throw Error('对局或轮次已变化，请刷新');
  if (![0,1].includes(seat) || (!state.agent && seat!==0)) throw Error('无效座位');
  const s = structuredClone(state);
  if (a.action==='resign') {
    s.result = 1-seat;
    s.orders = [null,null];
    return s;
  }
  if (a.action!=='submit' || s.orders[seat]) throw Error('动作无效或本轮已锁定');
  check(a.order);
  s.orders[seat] = a.order;
  if (!s.agent) s.orders[1] = bot(s.players[1],rng);
  if (s.orders.every(Boolean)) resolve(s,rng);
  return s;
}
function resolve(s,rng) {
  const {players,orders,round} = s;
  const plans = players.map((p,i) => plan(p,orders[i]));
  const turns = players.map((p,i) => {
    const order = orders[i], changed = select(p,plans[i].target);
    return {...facts(order,roll(p,order,rng)),changed,against:plans[1-i].f.attack,states:s.states};
  });
  const mods = turns.map((f,i) => effects(players[i],f,rng));
  for (const m of mods) for (const key of m.states) s.states[key] = table.states[key].rounds;
  const directScale = Object.keys(s.states).reduce((n,key) => n*table.states[key].direct,1);
  const sky = table.weather[(round-1)%table.weather.length];
  const shots = turns.map((f,i) => {
    const p = players[i], m = mods[i];
    const weather = sky.attack===f.attack ? sky.boost*(1+sky.gain*f.share(sky.amplifier)) : 0;
    const base = balance.power*(f.sum+m.extra)*(1+m.boost+weather);
    const weak = Math.max(p.weak,mods[1-i].weaken);
    p.weak = mods[1-i].weaken;
    if (!f.attack) {
      p.charge = balance.charge;
      return {direct:f.against ? base*balance.counter+m.counter : 0};
    }
    const power = base*(1+p.charge)*(1-weak);
    p.charge = 0;
    return m.dot ? {direct:0,dot:{left:m.dot.left,damage:Math.round(power*m.dot.ratio)}} : {direct:power};
  });
  // Both outgoing hits are final before either seat loses HP.
  const rows = players.map((p,i) => {
    const f = turns[i], m = mods[i], shot = shots[1-i], role = p.roles[p.active];
    const heal = Math.min(s.maxHp/2-role.hp,m.heal);
    role.hp += heal;
    const direct = Math.max(0,Math.round(shot.direct*(f.attack?1:balance.defend)*directScale)-m.guard);
    if (shot.dot) p.dots.push(shot.dot);
    if (m.clear) p.dots = [];
    const dot = Math.max(0,p.dots.reduce((t,d) => t+d.damage,0)-m.ward);
    p.dots = p.dots.filter(d => --d.left>0);
    role.hp = Math.max(0,role.hp-direct-dot);
    if (!role.hp) role.hp = survive(p,f,m.notes);
    if (!role.hp && total(p)) p.active = 1-p.active;
    if (p.field && !--p.field.left) p.field = null;
    return {order:f.order,dice:f.dice,main:f.main,aux:f.aux,role:role.name,changed:f.changed,
      stance:stance(f),direct,dot,heal,hp:role.hp,notes:m.notes};
  });
  s.history.push({round,sky:sky.name,states:{...s.states},rows});
  for (const key of Object.keys(s.states)) if (--s.states[key]===0) delete s.states[key];
  s.orders = [null,null];
  const [a,b] = players.map(total);
  if (!a || !b || round>=balance.rounds) s.result = a===b ? -1 : Number(b>a);
  else s.round++;
}
module.exports = {start,view,preview,submit,bot,total};
