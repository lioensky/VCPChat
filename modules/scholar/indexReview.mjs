const size = 10;
const words = s => [...new Set(String(s).split(/[,，;；、\n]+/).map(w=>w.trim()).filter(Boolean))];
export function pdfKeywords(text) {
    const match = text.match(/(?:^|\n)\s*(?:key\s*words?|index terms|关键词|关键字)\s*[:：—–-]\s*([^\n]{2,500})/i);
    return match ? words(match[1].replace(/[.。]\s*$/, '')).filter(w=>w.length<=100).slice(0,20) : [];
}
const vendor = new URL('../../vendor/pdfjs/',import.meta.url).href;
async function fromPdf(api,d) {
    const lib = await import(`${vendor}pdf.min.mjs`);
    lib.GlobalWorkerOptions.workerSrc = `${vendor}pdf.worker.min.mjs`;
    const loading = lib.getDocument({data:await api.pdfBytes({id:d.id,hash:d.pdf}),isEvalSupported:false,useWasm:false,cMapUrl:`${vendor}cmaps/`,cMapPacked:true});
    try {
        const doc = await loading.promise;
        for (let i=1;i<=Math.min(doc.numPages,2);i++) {
            const page = await doc.getPage(i), {items} = await page.getTextContent();
            const result = pdfKeywords(items.map(v=>(v.str||'')+(v.hasEOL?'\n':' ')).join(''));
            if (result.length) return result;
        }
        return [];
    } finally { await loading.destroy(); }
}
const ready = d => !d.blocked && d.title.trim() && words(d.tags).length && words(d.tags).length<=100 && words(d.tags).every(t=>t.length<=200);
export function reviewIndex(dialog,items,api,autoTags) {
    const drafts = items.map((r,order)=>({id:r.id,order,title:r.indexDraft?.title ?? r.record.title,abstract:r.indexDraft?.abstract ?? r.record.abstract ?? '',tags:(r.indexDraft?.tags ?? r.indexTags ?? r.record.tags ?? []).join(', '),localTags:r.localTags ?? [],pdf:r.artifacts.find(a=>a.kind==='pdf')?.hash,hint:'',version:0}));
    const removed = [], life = new AbortController();
    let page=0, busy=false, message='确认前不会写入索引。';
    const $ = k => dialog.querySelector(`[data-${k}]`);
    const list=$('list'), pages=()=>Math.max(1,Math.ceil(drafts.length/size));
    const includeLocal = $('include-local-tags');
    includeLocal.checked = true;
    const element=(tag,text)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;return n;};
    const listen=(node,event,fn)=>node.addEventListener(event,fn,{signal:life.signal});
    function summary() {
        const count=drafts.filter(ready).length;
        dialog.querySelector('strong').textContent=`索引入库预览 · ${drafts.length} 篇`;
        $('missing').textContent=`${drafts.length-count} 篇待处理`;
        $('missing').disabled=busy||count===drafts.length;
        $('page').textContent=`${page+1} / ${pages()}`;
        $('prev').disabled=busy||!page; $('next').disabled=busy||page+1>=pages();
        $('close').disabled=busy; $('submit').disabled=busy||!count;
        includeLocal.disabled=busy || !drafts.some(d=>d.localTags.length);
        $('submit').textContent=busy?'正在入库…':`确认入库（${count} 篇）`;
        $('status').textContent=message; $('undo').hidden=!removed.length; $('undo').disabled=busy;
    }
    function render() {
        page=Math.min(page,pages()-1); list.replaceChildren();
        for(const d of drafts.slice(page*size,page*size+size)) {
            const card=element('article');card.dataset.paper=d.id;
            const remove=element('button','×'); remove.className='review-remove';remove.title='从本批移除';remove.setAttribute('aria-label',`从本批移除：${d.title}`);
            remove.onclick=()=>{drafts.splice(drafts.indexOf(d),1);removed.push(d);message=`已从本批移除《${d.title}》`;render();}; card.append(remove);
            function field(caption,key,tag,max,placeholder) {
                const label=element('label',caption), input=element(tag);input.value=d[key];input.maxLength=max;input.placeholder=placeholder;input.dataset.field=key;
                if(tag==='textarea')input.rows=key==='abstract'?3:1;
                input.oninput=()=>{d[key]=input.value;d.version++;d.hint='';feedback.textContent='';summary();}; label.append(input);card.append(label);return input;
            }
            field('标题','title','textarea',1000,'论文标题');field('摘要','abstract','textarea',24000,'粘贴或补写摘要');
            const tags=field('关键词 · 逗号或分号分隔','tags','input',12000,'输入关键词，回车整理');
            const chips=element('div');chips.className='review-chips';
            function drawChips(){chips.replaceChildren();for(const w of words(d.tags)){const b=element('button',`${w} ×`);b.title=`移除关键词：${w}`;b.onclick=()=>{d.tags=words(d.tags).filter(t=>t!==w).join(', ');tags.value=d.tags;d.version++;drawChips();summary();};chips.append(b);}}
            tags.addEventListener('input',drawChips);tags.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();tags.value=d.tags=words(d.tags).join(', ');drawChips();}};drawChips();card.append(chips);
            if (d.localTags.length) {
                const local = element('div', `本地标签 · ${d.localTags.join('、')}`);
                local.className = 'review-local-tags';
                card.append(local);
            }
            const suggest=element('button','从摘要建议'); suggest.title='只发送标题和摘要';suggest.onclick=()=>void enrich(d,false);card.append(suggest);
            const feedback=element('span',d.hint||(!words(d.tags).length?' 待补关键词':''));feedback.className='review-feedback';card.append(feedback);list.append(card);
        }
        if(!drafts.length)list.append(element('p',removed.length?'本批暂无论文，可撤销移除。':'本批已处理完毕。'));
        list.inert=busy; summary();
    }
    async function enrich(d,automatic) {
        if(d.loading || busy || life.signal.aborted || !drafts.includes(d))return;
        const version=d.version;d.loading=true;
        const valid=()=>!busy&&!life.signal.aborted&&drafts.includes(d)&&version===d.version;
        try {
            let suggestions=[];
            if(automatic&&d.pdf){try{suggestions=await fromPdf(api,d);}catch{/* no readable text layer */}}
            if(!valid())return;
            const pdf=suggestions.length>0;
            if(!pdf && (!automatic || autoTags) && d.abstract.trim()) suggestions=await api.suggestIndexTags({title:d.title,abstract:d.abstract});
            if(!valid())return;
            d.tags=words([...words(d.tags),...suggestions].join(', ')).join(', ');
            d.hint=pdf?' PDF 关键词，请核对':suggestions.length?' AI 建议，请核对':d.abstract.trim()?' 可手填或请求 AI 建议':' 请手填关键词，或先补写摘要';
        }catch(error){if(valid())d.hint=` ${error.message}`;}
        finally {d.loading=false;if(valid()){
            const card=[...list.children].find(n=>n.dataset.paper===d.id);
            if(card){const input=card.querySelector('[data-field=tags]');input.value=d.tags;const hint=d.hint;input.dispatchEvent(new Event('input'));d.hint=hint;card.querySelector('.review-feedback').textContent=hint;}
            summary();
        }}
    }
    listen($('prev'),'click',()=>{page--;render();list.scrollTop=0;});listen($('next'),'click',()=>{page++;render();list.scrollTop=0;});
    listen($('missing'),'click',()=>{const i=drafts.findIndex(d=>!ready(d));if(i<0)return;page=Math.floor(i/size);render();const card=list.children[i%size];card.querySelector(`[data-field=${drafts[i].title.trim()?'tags':'title'}]`).focus();});
    listen($('undo'),'click',()=>{const d=removed.pop();drafts.push(d);drafts.sort((a,b)=>a.order-b.order);page=Math.floor(drafts.indexOf(d)/size);message=`已恢复《${d.title}》`;render();});
    listen($('close'),'click',()=>dialog.close());listen(dialog,'cancel',e=>{if(busy)e.preventDefault();});
    listen($('submit'),'click',async()=>{
        if(busy)return;const batch=drafts.filter(ready);busy=true;list.inert=true;summary();let ok=0;
        try{for(const d of batch){try{await api.buildIndex({id:d.id,title:d.title,abstract:d.abstract,tags:words(d.tags),includeLocalTags:includeLocal.checked});drafts.splice(drafts.indexOf(d),1);ok++;}catch(error){d.hint=error.message;try{d.blocked=(await api.list({folder:'all'})).items.find(r=>r.id===d.id)?.indexPending;}catch{/* preserve draft */}}}}
        finally{busy=false;message=`已入库 ${ok} 篇${batch.length-ok?`，失败 ${batch.length-ok} 篇，草稿已保留`:''}`;render();}
    });
    dialog.showModal();render();
    void (async()=>{for(const d of [...drafts]){if(life.signal.aborted)break;if(!d.tags)await enrich(d,true);}})();
    return new Promise(resolve=>dialog.addEventListener('close',()=>{life.abort();list.replaceChildren();resolve();},{once:true}));
}
