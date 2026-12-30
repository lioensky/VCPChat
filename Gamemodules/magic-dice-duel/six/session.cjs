'use strict';
const fs = require('node:fs');
const {start,submit,view,preview} = require('./match.cjs');
const {table,axes} = require('./content.cjs');

// One local expansion table. The caller supplies the seat, never the payload.
module.exports = function session(file, notify) {
  let state;
  return function act(agent, a = {}) {
    const seat = agent ? 1 : 0;
    if (!state && fs.existsSync(file)) {
      state = JSON.parse(fs.readFileSync(file,'utf8'));
    }
    if (state && state.version !== 2) throw Error('六灵性存档版本不兼容');
    let next;
    if (a.action === 'start') {
      if (state?.result === null) throw Error('请先结束六灵性当前对局');
      next = start(a.hp,agent);
    } else {
      if (!state) return null;
      if (agent && agent !== state.agent) throw Error('非本桌对手');
      if (a.action === 'preview') return preview(state.players[seat],a.order);
      if (a.action !== 'status') next = submit(state,seat,a);
    }
    if (next) {
      fs.writeFileSync(file+'.tmp',JSON.stringify(next),{mode:0o600});
      fs.renameSync(file+'.tmp',file);
      state = next;
      notify();
    }
    return {...view(state,seat),axes,sky:table.weather[(state.round-1)%table.weather.length].name};
  };
};
