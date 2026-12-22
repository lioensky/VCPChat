'use strict';
// All choices belong to this response only. No filesystem or network writes.
globalThis.memoLinkLab = ({data,args,left,right,node,button,fmt,meter}) => {
    if (!args.linkLab) return null;
    const {chunks,fileTags,ranks,linkLab:lab,v5}=data;
    const targets=lab?.targets || [];
    const byId=new Map(chunks.map(c=>[c.id,c]));
    const read=new Map((v5?.candidates||[]).map(c=>[c.chunkId??c.id,c]));
    const ann=data.recallPools?.warped;
    const available=Array.isArray(ann) && v5 && v5.diagnostics?.available!==false;
    const top=new Set([...ann?.slice(0,args.k)||[], ...[...read].filter(([,x])=>x.rank<=args.k).map(([id])=>id)]);
    const covered=new Set([...top].map(id=>byId.get(id)?.fileId));
    const groups=new Map(), misses=new Map();
    for (const c of chunks) {
        if (!groups.has(c.fileId)) groups.set(c.fileId,[]);
        groups.get(c.fileId).push(c);
    }
    if (available && args.compareJev) (ranks.Jev||[]).slice(0,args.k).forEach(({id,score},i)=>{
        const c=byId.get(id);
        if (!c || !Number.isFinite(score) || score<=0 || covered.has(c.fileId) || misses.has(c.fileId)) return;
        misses.set(c.fileId,{id,rank:i+1,score});
    });
    const pairCache=new Map(), picks=new Map(), checked=new Set();
    const valid=name=>typeof name==='string' && !!name && name.trim()===name && [...name].length<=128 && !/[\p{Cc}[\]→↔≡←<>\uFEFF\u200B]/u.test(name);
    function pairs(file) {
        if (pairCache.has(file)) return pairCache.get(file);
        const sources=(fileTags[file]||[]).filter(t=>t.globalFileUnique===true);
        const edges=[], cells=new Map();
        for (const s of sources) for (const t of targets) {
            const d=t.distances?.[s.id];
            if (s.id===t.id || !Number.isFinite(d)) continue;
            const edge={s,t,d,live:t.existing?.[s.id],safe:valid(s.name)&&valid(t.name)&&s.name!==t.name};
            edges.push(edge);cells.set(`${s.id}:${t.id}`,edge);
        }
        edges.sort((a,b)=>a.d-b.d || a.s.id-b.s.id || a.t.id-b.t.id);
        const tiers=new Map();
        if (edges.length) for (const [i,name] of [[0,'最近'],[Math.floor((edges.length-1)/2),'折中'],[edges.length-1,'最远']]) {
            const e=edges[i];tiers.set(e,tiers.has(e)?tiers.get(e)+' / '+name:name);
        }
        const model={sources,edges,tiers,cells};pairCache.set(file,model);return model;
    }
    const clamp=x=>Math.min(1,Math.max(0,x));
    function preview(box,c,edge,w) {
        box.replaceChildren();
        const trace=read.get(c.id)?.topologyV3, cal=v5?.parameters?.queryCalibration;
        const axes=trace?.linkAxes;
        if (edge.live!=null) return box.append(`已发布同向边 [${edge.live}]，不重复添加或模拟覆盖。`);
        if (!trace) return box.append(ann?.includes(c.id)?'未见 V5 读出，无法试算':'未进双曲池，Link 不补召回');
        if (!axes?.length || !cal || axes.length!==cal.supersededIds?.length || !trace.linkTagIds?.includes(edge.s.id) ||
            ![trace.genusGate,trace.differentiaScore,cal.differentiaConfidence,cal.differentiaMixingCap].every(Number.isFinite)) return box.append('缺有效父轴、种差或源 Tag 读出证据，不估算收益。');
        let gate=1;
        for (const [id,raw,live] of axes) {
            const cos=edge.t.cos?.[id];
            if (![raw,live,cos].every(Number.isFinite)) return box.append('父轴测量不完整');
            const affinity=Math.max(live,Math.min(1,raw+w*Math.max(0,cos-raw)));
            gate=Math.min(gate,clamp((affinity-.5)/.22));
            box.append(node('div',`父 #${id} · 原始 ${fmt(raw)} · 端点 ${fmt(cos)} · 在线 ${fmt(live)} → ${fmt(affinity)}`));
        }
        if (trace.genusExactFocusTargetId!=null) gate=1;
        const delta=Math.max(0,gate-trace.genusGate)*clamp(cal.differentiaMixingCap)*clamp(cal.differentiaConfidence)*clamp(trace.differentiaScore);
        meter(box,'在线属门',trace.genusGate);meter(box,'试算属门',gate);
        box.append(node('b',`Δ 查询混合项 ${fmt(delta)}`),node('p','仅试算单边，不含场共振、最终分与名次。'));
    }
    let file,chunk,manual=!misses.size,back;
    const pick=f=>{
        if (!picks.has(f)) picks.set(f,{edge:pairs(f).edges[0],w:1});
        return picks.get(f);
    };
    const line=f=>{const {edge,w}=pick(f);return `Link: ${edge.s.name} → ${edge.t.name} [${w.toFixed(2)}]`;};
    function draft() {
        const title=args.query.replace(/[\p{Cc}\u2028\u2029]+/gu,' ').slice(0,160).trim() || '观澜实验';
        globalThis.memoLinks.open('',[`Title: ${title}`,...Array.from(checked,line),''].join('\n'));
    }
    const search=node('input',null,'ml-link-search');
    search.type='search';search.placeholder='筛选 Link…';
    search.setAttribute('aria-label','筛选 Link');
    search.title='按当前源 Tag、目标 Tag、索引名或编号筛选，空格分隔多个词';
    function list() {
        const bar=node('div',null,'ml-bar');
        bar.append(button('← 返回排名与河道',back),button(`Jev 补集 ${misses.size}`,()=>switchList(false),!manual),button(`手动 · 全池 ${groups.size}`,()=>switchList(true),manual));
        const rows=[], count=node('small');
        count.setAttribute('aria-live','polite');
        bar.append(search,count);
        left.replaceChildren(bar,node('p','双曲 ANN / V5 前 K 已覆盖的文件不自动建议。每文件勾选一条，默认不选。'));
        if (!available || !args.compareJev || !ranks.Jev?.some(x=>x.score>0)) left.append(node('p','无有效 Jev 或 V5 对照，可手动选文件。'));
        const make=button(`生成初稿 (${checked.size})`,draft);make.disabled=!checked.size;
        left.append(make,node('small',' 仅预填编辑器 · 请核对未发布声明再保存'));
        for (const f of manual?groups.keys():misses.keys()) {
            const hit=misses.get(f), c=byId.get(hit?.id)||groups.get(f)[0];
            const row=node('div',null,'ml-link-row'), label=node('label'), check=node('input');
            check.type='checkbox';check.checked=checked.has(f);
            const edge=pick(f).edge;
            check.disabled=!edge?.safe || edge.live!=null;
            check.onchange=()=>{if(check.checked) checked.add(f); else checked.delete(f);list();if (file===f) detail();};
            label.append(check,` F${f}`);
            const cause=!ann?.includes(c.id)?'未入双曲池':!read.has(c.id)?'未见读出':`V5 #${read.get(c.id).rank}`;
            row.append(label,button(`${c.dbName||'候选'} · #${c.id} · ${cause}`+(hit?` · Jev #${hit.rank} / ${fmt(hit.score)}`:''),()=>{file=f;chunk=c.id;detail();list();},file===f));
            if (edge) row.append(node('div',line(f)+(edge.live!=null?' · 已发布':'')));
            rows.push({row,text:row.textContent.toLowerCase()});
            left.append(row);
        }
        function filter() {
            const terms=search.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
            let hits=0;
            for (const {row,text} of rows) {
                row.hidden=!terms.every(term=>text.includes(term));
                if (!row.hidden) hits++;
            }
            count.hidden=!terms.length;
            count.textContent=hits?`${hits}/${rows.length}`:'无匹配';
        }
        search.oninput=filter;
        filter();
    }
    function switchList(value) {
        manual=value;file=(manual?groups:misses).keys().next().value;chunk=misses.get(file)?.id??groups.get(file)?.[0].id;
        detail();list();
    }
    function detail() {
        right.replaceChildren(node('b',`Link · G${v5?.fixGeneration??'—'} · ${targets.length} 个正能量零跳种子`));
        if (!lab || lab.unavailable) return right.append(node('p',lab?.unavailable||'缺少测量数据，请更新 LightMemo 和原生模块后重新查询。'));
        const c=byId.get(chunk);if (!c) return right.append(node('p','本组没有候选文件。'));
        const nav=node('div',null,'ml-bar');
        for (const other of groups.get(file)) nav.append(button(`#${other.id}`,()=>{chunk=other.id;detail();},chunk===other.id));
        const copy=node('details');copy.append(node('summary','查看完整 Chunk'),node('pre',c.text));right.append(nav,copy);
        const {sources,edges,cells,tiers}=pairs(file),sel=pick(file);
        right.append(node('p',`独有源 ${sources.length} × 感应目标 ${targets.length} · 有效 ${edges.length} · — 自环或无坐标`));
        if (!edges.length) return right.append('没有可测的独有源与目标组合。');
        const bar=node('div',null,'ml-bar'), grid=node('div',null,'ml-link-grid'), table=node('table');
        const header=table.createTHead().insertRow();header.append(node('th','双曲距离'));
        for (const t of targets) {const th=node('th',t.name);th.title=`#${t.id} · ${t.type} · 能量 ${fmt(t.energy)}`;header.append(th);}
        const selectors=[];
        function choice(e,text) {
            const b=button(text,()=>{if(sel.edge!==e) checked.delete(file);sel.edge=e;refresh();list();});
            selectors.push([b,e]);return b;
        }
        for (const [e,name] of tiers) bar.append(choice(e,`${name} ${fmt(e.d)}`));
        const rows=table.createTBody();
        for (const s of sources) {
            const row=rows.insertRow();row.append(node('th',s.name));
            for (const t of targets) {
                const e=cells.get(`${s.id}:${t.id}`),cell=row.insertCell();
                if (e) cell.append(choice(e,fmt(e.d)+(e.live!=null?' ✓':'')));else cell.textContent='—';
            }
        }
        grid.append(table);
        const summary=node('h3'),slider=node('input'),box=node('div'),toggle=button('',()=>{if(checked.has(file)) checked.delete(file);else checked.add(file);refresh();list();});
        slider.type='range';slider.min=0;slider.max=2;slider.step=.05;slider.value=sel.w;slider.setAttribute('aria-label','见证权重');
        function refresh() {
            const e=sel.edge;
            for (const [b,x] of selectors) b.setAttribute('aria-pressed',String(x===e));
            summary.textContent=`${tiers.get(e)||'手动'} · ${line(file)} · ${edges.indexOf(e)+1}/${edges.length}`;
            toggle.disabled=!e.safe || e.live!=null;
            toggle.textContent=!e.safe?'名称不符合 Link 语法':e.live!=null?'已有关系':checked.has(file)?'取消选用':'选用此 Link';
            preview(box,c,e,sel.w);
        }
        slider.oninput=()=>{sel.w=Number(slider.value);refresh();if (checked.has(file)) list();};
        right.append(bar,grid,summary,slider,toggle,box);refresh();
    }
    return {count:misses.size,show(active,draw){back=draw;if(file==null){chunk=manual?active:misses.values().next().value?.id;file=byId.get(chunk)?.fileId;}detail();list();}};
};