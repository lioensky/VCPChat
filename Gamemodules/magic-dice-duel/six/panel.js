// Use the existing workshop dialog; leave any live base-game render queue intact.
export function mountSix({api,dlg,body,note,open,add,button}) {
  let order = '', selected = -1, id, ticket = 0;
  const visible = () => dlg.open && body.dataset.six === 'yes';
  dlg.addEventListener('close',()=>{delete body.dataset.six; ticket++;});
  async function refresh() {
    const seq = ++ticket;
    const s = await api.six({action:'status'});
    if (visible() && seq===ticket) draw(s);
  }
  async function act(payload) {
    await api.six(payload);
    await refresh();
  }
  document.querySelector('#six').onclick = () => {
    open('六灵性 · 双身份暗排');
    body.dataset.six = 'yes';
    note.textContent = '';
    refresh().catch(e=>{note.textContent=e.message;});
  };
  api.onSix(()=>{
    if (visible()) refresh().catch(e=>{note.textContent=e.message;});
  });
  function draw(s) {
    body.replaceChildren();
    const row = () => add(body,'div','','mrow');
    if (!s || s.result!==null) {
      if (s) add(body,'b',s.result<0?'平局':s.result===0?'胜利':'落败');
      const menu = row();
      for (const hp of [10000,8000]) button(menu,`陪练 · ${hp} HP`,()=>act({action:'start',hp}));
      add(body,'p','与 Agent 对战：请对方调用 MagicDiceDuel · SixSpirits，action=start，然后重新打开此面板。');
      if (!s) return;
    }
    if (id!==s.id) { id=s.id; order=s.axes; selected=-1; }
    if (s.own) order=s.own;
    const names = ['我方',s.opponent];
    add(body,'b',`第 ${s.round} 轮 · ${s.sky}　${Object.entries(s.states).map(([k,v])=>`${k} ${v}轮`).join(' ')}`);
    const team = row();
    s.players.forEach((p,i)=>{
      const box = add(team,'article');
      box.style.flex='1 1 260px';
      add(box,'b',`${names[i]} · ${p.hp} HP ${s.locked[i]?'已锁定':''}`);
      p.roles.forEach((r,j)=>{
        const label = `${j===p.active?'◆':'◇'} ${j+1} ${r.name} · ${r.pair}　${r.hp}/${s.maxHp/2}${r.ghostMark?' 〔鬼印〕':''}`;
        add(box,'div',label);
        const bar = add(box,'progress');
        bar.max=s.maxHp/2; bar.value=r.hp; bar.setAttribute('aria-label',label);
      });
      add(box,'small',`侵蚀 ×${p.dots.length}　${p.field?`${p.field.name} ${p.field.left}轮 · ${p.field.text}`:'无场地'}`);
      const status = [];
      for (const d of p.preDots || []) status.push(`暗伏 · 投前 ${d.damage} × ${d.left}轮`);
      if (p.pact) status.push(`悯心 ${p.pact}轮`);
      if (p.sanction) status.push(`圣裁 +${Math.round(100*p.sanction.boost)}% · ${p.sanction.left}轮`);
      if (p.extraNext) status.push(`镜甲 · 下次攻击 +${p.extraNext}骰`);
      if (status.length) add(box,'div',status.join(' ｜ '));
      const detail = add(box,'details');
      add(detail,'summary',p.build.map(c=>c.name).join(' · '));
      for (const c of p.build) add(detail,'div',`${c.name}〔${c.left??'常驻'}〕${c.text}`);
      p.fields.forEach((f,j)=>add(detail,'div',`换至${j+1} · ${f.name}：${f.text}`));
    });
    if (s.result===null) {
      const ref = {matchId:s.id,round:s.round};
      add(body,'p','点两蛊交换。前三票决：灯启杯攻，影寂石防。点数前二为主辅，同点靠前优先。第③④位启寂→一号，寂启→二号。');
      const hand = row();
      [...order].forEach((x,i)=>{
        if (i===3) add(hand,'span','｜');
        button(hand,`${i+1} ${x}`,()=>{
          if (selected<0) selected=i;
          else {
            const a=[...order];
            [a[i],a[selected]]=[a[selected],a[i]];
            order=a.join(''); selected=-1;
          }
          draw(s);
        },i===selected?'chosen':'').disabled=!!s.own;
      });
      const hint = add(body,'p',s.own?'已锁定，等待对手…':'');
      if (!s.own) api.six({action:'preview',order}).then(t=>{hint.textContent=t;},e=>{hint.textContent=e.message;});
      const actions = row();
      button(actions,'锁定并投掷',()=>act({...ref,action:'submit',order}),'chosen').disabled=!!s.own;
      button(actions,'认输',()=>{if (window.confirm('确认结束这局六灵性？')) return act({...ref,action:'resign'});});
    }
    for (const h of [...s.history].reverse()) {
      add(body,'b',`第 ${h.round} 轮 · ${h.sky}`);
      h.rows.forEach((r,i)=>{
        if (!r.dice.length) {
          add(body,'div',`${names[i]} ${r.role}　投前终局 · 未投骰　${r.notes.join(' · ')}`);
          return;
        }
        const dice = [...r.order].map((x,j)=>x+'⚀⚁⚂⚃⚄⚅'[r.dice[j]-1]).join(' ');
        add(body,'div',`${names[i]} ${r.role}　${dice}　主${r.main}辅${r.aux} ${r.stance}　承伤 ${r.direct} + 轮末侵蚀 ${r.dot-(r.preDot||0)}　回复 ${r.heal}　${r.notes.join(' · ')}`);
      });
    }
  }
}
