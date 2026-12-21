/* global api */
(() => {
    'use strict';
    const dialog = document.querySelector('#memo-lab');
    const $ = s => dialog.querySelector(s);
    const form = $('form'), fields = form.elements, folders = $('.ml-folders');
    const body = $('.ml-body'), status = $('[role=status]'), scope = $('select');
    let pending;
    const node = (kind, text, cls) => {
        const el = document.createElement(kind);
        if (text != null) el.textContent = text;
        if (cls) el.className = cls;
        return el;
    };
    const button = (text, action, pressed) => {
        const b = node('button', text);
        b.type = 'button';
        b.addEventListener('click', action);
        if (pressed != null) b.setAttribute('aria-pressed', String(pressed));
        return b;
    };
    const fmt = n => Number.isFinite(n) ? n.toFixed(5) : '—';
    function raw(parent, title, value) {
        if (value == null) return;
        const part = node('details');
        part.append(node('summary', title));
        part.addEventListener('toggle', () => {
            if (part.open && !part.querySelector('pre')) part.append(node('pre', JSON.stringify(value, null, 2)));
        });
        parent.append(part);
    }
    function meter(parent, label, n, cap = 1) {
        if (!Number.isFinite(n)) return;
        const row = node('div', null, 'ml-meter'), bar = node('span'), fill = node('i');
        fill.style.width = Math.min(100, Math.abs(n) * 100 / cap) + '%';
        if (n < 0) fill.style.background = 'var(--memo-warning)';
        bar.append(fill);
        row.append(node('small', label), bar, node('b', fmt(n)));
        parent.append(row);
    }
    function render(data, args) {
        const {chunks, fileTags, ranks, recallPools: pools = {}} = data;
        const tracks = Object.entries(ranks).filter(([name]) => args.compareJev || name !== 'Jev');
        const cols = tracks.map(([name, rows]) => ({name, hits:new Map(rows.map((x,i) => [x.id,{rank:i+1, score:x.score}]))}));
        const top = new Set(cols.flatMap(c => [...c.hits.keys()]));
        const tags = c => fileTags[c.fileId] || [];
        const names = new Map(), owners = new Map();
        for (const c of chunks) for (const t of tags(c)) {
            names.set(t.id, t.name);
            if (!owners.has(t.id)) owners.set(t.id, new Set());
            owners.get(t.id).add(c.fileId);
        }
        for (const r of [data.v4,data.v5]) for (const n of r?.queryRiverGraph?.nodes || []) if (n.name) names.set(n.id,n.name);
        const tagName = id => names.get(id) || `#${id}`;
        const left = node('div',null,'ml-pane'), right = node('div',null,'ml-pane');
        body.replaceChildren(left, right);
        let version = data.v5?.candidates?.length ? 'v5' : 'v4';
        let sort = cols.find(c => c.name.includes(version.toUpperCase()));
        let active = sort?.hits.keys().next().value ?? top.values().next().value ?? chunks[0]?.id;
        let focus = null, chains = false, all = !top.size, graph = false;
        function chip(id, exclusive = false) {
            const b = button((exclusive ? '✦ ' : '') + tagName(id), () => {
                focus = focus === id ? null : id;
                draw();
            }, focus === id);
            b.className = 'ml-tag' + (exclusive ? ' ml-exclusive' : '');
            b.title = `Tag #${id} · 候选池内 ${owners.get(id)?.size || 0} 个文件` + (exclusive ? ' · 全库仅此文件' : '');
            return b;
        }
        function chain(c) {
            const el = node('div',null,'ml-chain');
            for (const [i,t] of tags(c).entries()) {
                if (i) el.append(node('small','→'));
                const b = chip(t.id,t.globalFileUnique === true);
                b.title += ` · 文件序位 ${t.position}`;
                el.append(b);
            }
            if (!el.childElementCount) el.append(node('small','无文件标签'));
            return el;
        }
        const links = globalThis.memoLinkLab?.({data,args,left,right,node,button,fmt,meter});
        function draw() {
            const toolbar = node('div',null,'ml-bar');
            toolbar.append(button('排名',()=>{chains=false;draw();},!chains),button('Tag 河道',()=>{chains=true;draw();},chains),
                button(all ? '全部候选' : 'Top-K 并集',()=>{all=!all;draw();},all));
            if (links) toolbar.append(button(`Link 实验室 · ${links.count}`,()=>links.show(active,draw)));
            if (focus != null) toolbar.append(button(`${tagName(focus)} · ${owners.get(focus)?.size || 0} 文件 ×`,()=>{focus=null;draw();},true));
            const list = chunks.filter(c => (all || top.has(c.id)) && (focus == null || tags(c).some(t=>t.id===focus)));
            if (sort) list.sort((a,b)=>(sort.hits.get(a.id)?.rank ?? Infinity)-(sort.hits.get(b.id)?.rank ?? Infinity));
            if (list.length && !list.some(c=>c.id===active)) active=list[0].id;
            left.replaceChildren(toolbar,node('small',`显示 ${list.length} 块 · ✦ 全库仅此文件 · 点击 Tag 筛选`));
            if (!list.length) left.append(node('p','当前范围没有匹配的 Chunk，可切换全部候选或清除标签。'));
            const pick = c => button(`#${c.id}`,()=>{active=c.id;draw();},c.id===active);
            if (chains) {
                const groups = new Map();
                for (const c of list) {
                    if (!groups.has(c.fileId)) groups.set(c.fileId,[]);
                    groups.get(c.fileId).push(c);
                }
                for (const [file, group] of groups) {
                    const row = node('div',null,'ml-bar');
                    row.append(node('b',`${group[0].dbName} · F${file}`),...group.map(pick));
                    left.append(row,chain(group[0]));
                }
            } else {
                const table = node('table'), tr = table.createTHead().insertRow();
                tr.append(node('th','Chunk'));
                for (const col of cols) {
                    const th=node('th');
                    const label = col.name.includes('V3/4') ? 'V4' : col.name.includes('V5') ? 'V5' : col.name.split(' ')[0];
                    const b=button(label,()=>{sort=col;draw();},sort===col);
                    b.title=col.name; th.append(b); tr.append(th);
                }
                const tbody=table.createTBody();
                for (const c of list) {
                    const row=tbody.insertRow();
                    if (c.id===active) row.className='ml-selected';
                    const title=pick(c); title.title=String(c.text || '').slice(0,180);
                    row.insertCell().append(title);
                    for (const col of cols) {
                        const hit=col.hits.get(c.id), cell=row.insertCell();
                        cell.append(hit ? `#${hit.rank}` : '—');
                        if (hit) cell.append(node('br'),node('small',fmt(hit.score)));
                    }
                }
                left.append(table);
            }
            detail(list.find(c=>c.id===active));
        }
        function detail(c) {
            const r=data[version], graphData=r?.queryRiverGraph;
            const controls=node('div',null,'ml-bar');
            for (const key of ['v4','v5']) controls.append(button(key.toUpperCase(),()=>{version=key;detail(c);},version===key));
            controls.append(button('读出',()=>{graph=false;detail(c);},!graph),button('传播河网',()=>{graph=true;detail(c);},graph));
            right.replaceChildren(controls);
            right.scrollTop=0;
            const d=r?.diagnostics;
            right.append(node('p',`Ω ${fmt(r?.omega?.omega)} · G${r?.fixGeneration ?? '—'} · 供给 ${d?.offeredCandidates ?? '—'} → 入选 ${d?.selectedCandidates ?? '—'} → 返回 ${d?.returnedCandidates ?? '—'}`));
            if (!r || d?.available===false) right.append(node('p',d?.reason || '本轨没有可用读出'));
            if (c) {
                right.append(node('b',`#${c.id} · ${c.dbName} / 文件 ${c.fileId}`),chain(c));
                const recall = key => {const i=pools?.[key]?.indexOf(c.id);return i==null?'未知':i<0?'未入池':`#${i+1}`;};
                right.append(node('small',`召回序位 · TDB ${recall('tdb')} · 双曲 ${recall('warped')}`));
            }
            if (graph) {
                const edges=graphData?.edges || [];
                right.append(node('h3',`查询传播 · ${edges.length} 条可见边${graphData?.truncated?'（已截断）':''}`));
                const nodes=node('div',null,'ml-chain');
                for (const n of graphData?.nodes || []) nodes.append(chip(n.id));
                right.append(nodes);
                const max=Math.max(1e-12,...edges.map(e=>e.flow || 0));
                for (const e of edges) {
                    if (focus!=null && ![e.sourceId,e.targetId].includes(focus)) continue;
                    const line=node('div',null,'ml-flow'+(e.wormhole?' ml-hole':''));
                    line.append(chip(e.sourceId),' → ',chip(e.targetId));
                    meter(line,(e.wormhole?'虫洞':'普通')+(e.immediateReturn?' · 回流':' · 流量'),e.flow,max);
                    right.append(line);
                }
            } else if (c) {
                right.append(node('div',c.text,'ml-copy'));
                const item=r?.candidates?.find(x=>(x.chunkId ?? x.id)===c.id);
                if (!item) right.append(node('p','本轨未返回该候选的评分诊断。'));
                else {
                    const t=item.topologyV3 || {}, b=t.wormholeUnified?.budget;
                    right.append(node('h3',`读出 #${item.rank ?? '—'} · ${fmt(item.score)}`));
                    for (const [label,n] of [['原始查询',t.queryScore],['运输后',t.transportedQueryScore],['种差余弦',t.differentiaScore],['属门',t.genusGate],['基础分',item.baseScore],['最终分',item.score]]) meter(right,label,n);
                    if (t.genusEvidence) right.append(node('small',`限制父轴 ${tagName(t.genusEvidence.parentId)} · 亲和度 ${fmt(t.genusEvidence.affinity)}`));
                    for (const [parent,w] of t.fixWitnesses || []) {
                        const line=node('div',null,'ml-flow ml-hole');
                        line.append(node('b',`RiverFix · 父轴 ${tagName(parent)}`),node('br'),chip(w.sourceId),' ⇢ ',chip(w.targetId),` × ${w.weight}`,node('br'),`${fmt(w.original)} → ${fmt(w.affinity)}`);
                        right.append(line);
                    }
                    if (b) {
                        right.append(node('h3','分数账本 · 基础 + 场 + 路径 + 图 − 裁剪'),node('p',`${[b.base,b.field,b.path,b.graphApplied].map(fmt).join(' + ')} − ${fmt(b.clip)} = ${fmt(b.final)}`));
                        raw(right,'共享预算明细',b);
                    }
                    raw(right,'候选数学诊断',item);
                }
            }
            if (r) {
                const meta={...r}; delete meta.candidates;
                raw(right,'Ω、路线与读出参数',meta);
            }
            raw(right,'EPA、残差与传播观测',data.observations?.[version]);
            raw(right,'召回与过滤诊断',data.diagnostics);
        }
        draw();
    }
    const filter = $('.ml-filter'), needle = $('.ml-filter input');
    const toggle = $('.ml-toggle');
    function syncToggle() {
        const selected = [...folders.querySelectorAll(':checked')].map(x=>x.value);
        toggle.textContent = `${folders.hidden?'展开':'收起'} · 已选 ${selected.length}`;
        toggle.title = selected.join('、') || '选择检索索引';
        toggle.setAttribute('aria-expanded',String(!folders.hidden));
    }
    function expand(open) {
        toggle.hidden = scope.value==='all';
        filter.hidden = folders.hidden = toggle.hidden || !open;
        syncToggle();
    }
    toggle.addEventListener('click',()=>expand(folders.hidden));
    function filterFolders() {
        const q = needle.value.trim().toLowerCase();
        let visible = 0;
        for (const label of folders.querySelectorAll('label')) {
            label.hidden = !label.textContent.toLowerCase().includes(q);
            if (!label.hidden) visible++;
        }
        $('.ml-filter small').textContent = `匹配 ${visible}`;
        syncToggle();
        folders.scrollTop = 0;
    }
    needle.addEventListener('input',filterFolders);
    folders.addEventListener('change',()=>{
        const top=folders.scrollTop; filterFolders(); folders.scrollTop=top;
    });
    function refreshFolders() {
        expand(true);
        if (folders.hidden) return;
        const selected=new Set([...folders.querySelectorAll(':checked')].map(x=>x.value));
        folders.replaceChildren();
        for (const name of globalThis.memoFolderCatalog || []) {
            if (['MusicDiary','RiverFix'].includes(name) || name.startsWith('已整理') || name.endsWith('簇')) continue;
            const label=node('label'), input=node('input');
            input.type='checkbox'; input.value=name; input.checked=selected.has(name);
            label.append(input,name); folders.append(label);
        }
        if (!folders.childElementCount) folders.append('索引列表尚不可用，请刷新文件夹后重试。');
        filterFolders();
    }
    scope.addEventListener('change',refreshFolders);
    document.querySelector('#lab-open').addEventListener('click',()=>{
        refreshFolders(); dialog.showModal(); fields.query.focus();
    });
    function stop() {
        pending?.abort(); pending=null; $('.ml-run').textContent='检索';
    }
    $('.ml-close').addEventListener('click',()=>dialog.close());
    dialog.addEventListener('close',()=>{if(pending) status.textContent='已停止等待';stop();});
    dialog.addEventListener('keydown',e=>{if(e.key==='Escape') e.stopPropagation();});
    body.append(node('div','输入查询，比较四条原生轨道与可选 Jev。✦ 标记全库仅一个文件持有的 Tag。','ml-empty'));
    form.addEventListener('submit',async e=>{
        e.preventDefault();
        if (pending) {stop();status.textContent='已停止等待，服务端可能仍在处理';return;}
        const args={command:'memory_ab',output:'data',maid:'Memo',signature:$('.ml-maid').value.trim(),query:fields.query.value.trim(),
            k:fields.k.valueAsNumber,candidateK:fields.candidateK.valueAsNumber,compareJev:fields.jev.checked,linkLab:fields.linkLab.checked,searchAll:scope.value==='all',
            folders:scope.value==='all'?[]:[...folders.querySelectorAll(':checked')].map(x=>x.value)};
        if (!args.query || args.k>args.candidateK || (!args.searchAll && !args.folders.length)) {
            if (!args.searchAll && !args.folders.length) expand(true);
            status.textContent='请输入查询、选择索引并确保 K 不超过候选数';return;
        }
        expand(false);
        const controller=new AbortController(); pending=controller;
        const timer=setTimeout(()=>controller.abort(),150000);
        $('.ml-run').textContent='停止等待'; status.textContent='检索中…';body.replaceChildren();
        try {
            const settings=await api.loadSettings();
            if (pending!==controller) return;
            const res=await globalThis.vcpServerRoutes.postHumanTool(settings,'LightMemo',args,{signal:controller.signal});
            if (!res.ok) throw Error(res.status===403?'当前 HumanTool 未授权 LightMemo.memory_ab':`HTTP ${res.status}`);
            const data=await res.json();
            if (pending!==controller) return;
            if (data.schema!=='memo-lab-v1') throw Error(data.plugin_error || data.plugin_execution_error || '未收到实验数据，请更新 LightMemo.js 并重启后端');
            render(data,args);
            const pools=data.recallPools;
            status.textContent=`${args.query.slice(0,32)} · 并集 ${data.chunks.length} / 重合 ${pools?.overlap ?? '—'} · Jev ${!args.compareJev?'关闭':data.ranks.Jev?.length?'已评分':'无有效评分'}`;
        } catch(err) {
            if (pending===controller) {body.replaceChildren();status.textContent=controller.signal.aborted?'等待超时':err.message;}
        } finally {
            clearTimeout(timer);
            if (pending===controller) {pending=null;$('.ml-run').textContent='检索';}
        }
    });
})();
