import { layoutPdfPage, cropPdfRegion } from '../services/pdfRegionLayout.mjs';
import { setupPaperFind, findInBody, findInPdf } from './paperFind.mjs';

const api = window.scholar;
const el = id => document.getElementById(id);
const scheme = window.matchMedia('(prefers-color-scheme: light)');
const applyTheme = () => document.body.classList.toggle('light-theme', scheme.matches);
applyTheme();
scheme.addEventListener('change', applyTheme);
if (api.isMac) document.body.classList.add('mac-titlebar');
api.onThemeStylesheetUpdated(revision => {
    if (Number.isSafeInteger(revision)) el('scholar-theme').href = `../../styles/themes.css?v=${revision}`;
});
const detail = el('detail');
const paperFind = setupPaperFind(detail.parentElement);
const notice = value => { el('notice').textContent = value; };
const msg = error => error?.message?.replace(/^Error invoking remote method 'scholar:request': Error: /, '') || '操作失败';
const make = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (cls) node.className = cls;
    return node;
};
function button(text, run) {
    const node = make('button', text);
    node.type = 'button';
    node.addEventListener('click', async () => {
        node.disabled = true;
        try { await run(); } catch (error) { notice(msg(error)); }
        finally { node.disabled = false; }
    });
    return node;
}
const option = (text,value) => Object.assign(make('option',text), { value });
let mode = 'discover', requestNumber = 0, selected = 0, page = 1, query = '', folders = [], pdfSession;
const kindNames = { html:'原生正文 · HTML', tei:'PDF 提取稿 · TEI', pdf:'PDF 原版', tex:'TeX 源包（已归档）' };
function closePdf() {
    const old = pdfSession;
    pdfSession = null;
    old?.draw?.cancel();
    old?.loading?.destroy().catch(() => {});
}
function resetDetail() {
    selected++;
    closePdf();
    paperFind.setSource(null);
    detail.replaceChildren(make('p','选择一篇论文以查看书目、下载并阅读原文。','empty'));
}
function showRows(items, local, append = false) {
    if (!append) el('results').replaceChildren();
    for (const row of items) {
        const r = row.record;
        const item = make('li');
        const title = button(r.title, () => local ? showPaper(row) : showResult(row));
        title.append(make('small', [r.date, ...(row.sources || []), local ? (row.artifacts.some(a=>a.kind!=='tex') ? '可离线读' : '仅书目') : row.saved ? '已入库' : ''].filter(Boolean).join(' · ')));
        item.append(title);
        el('results').append(item);
    }
}
async function refreshLocal() {
    const own = ++requestNumber;
    const folder = el('folders').value || 'all';
    const result = await api.list({ query, folder });
    if (mode !== 'library' || own !== requestNumber) return;
    folders = result.folders;
    el('folders').replaceChildren(option('全部','all'),option('未分类','none'),...folders.map(f=>option(f.name,String(f.id))));
    el('folders').value = folder;
    notice(result.items.length ? `${result.items.length} 篇馆藏` : '这个范围内暂无论文');
    showRows(result.items,true);
}
async function search(append = false) {
    if (!query) { notice('输入标题、主题或 arXiv ID'); return; }
    const own = ++requestNumber;
    const next = append ? page + 1 : 1;
    el('more').hidden = true;
    if (!append) el('results').replaceChildren();
    notice('查询 OpenAlex 和 arXiv…');
    try {
        const result = await api.search({ query, page:next });
        if (own !== requestNumber || mode !== 'discover') return;
        page = next;
        showRows(result.items,false,append);
        notice([`${result.items.length} 条结果`,...result.warnings].join(' · '));
        el('more').hidden = !result.hasMore;
    } catch (error) { if (own === requestNumber) notice(msg(error)); }
}
function header(record) {
    paperFind.setSource(null);
    detail.replaceChildren(make('h1',record.title));
    detail.parentElement.scrollTop = 0;
    detail.append(make('p',[record.date,record.authors.join('、')].filter(Boolean).join(' · '),'muted'));
    if (record.doi) detail.append(make('p',`DOI: ${record.doi}`,'muted'));
    if (record.tags.length) detail.append(make('p',record.tags.join(' · '),'muted'));
}
function abstract(record) {
    const body = make('div',null,'prose');
    body.append(make('h2','摘要'),make('p',record.abstract || '该来源没有提供摘要。'));
    return body;
}
function showResult(row) {
    const own = ++selected;
    closePdf();
    header(row.record);
    const actions = make('div',null,'actions');
    for (const [label,download] of [[row.saved?'打开已有馆藏':'仅收藏',false],['入库并下载',true]]) {
        actions.append(button(label, async () => {
            const item = await api.save(row.token);
            if (own !== selected) return;
            if (!download) return showPaper(item);
            notice('正在获取全文…');
            try {
                const result = await api.download({id:item.id,mode:'read'});
                if (own === selected) await showPaper(result.item,result.artifact,result.warnings);
            } catch (error) { if (own === selected) { await showPaper(item); notice(`书目已入库。${msg(error)}`); } }
        }));
    }
    detail.append(actions,abstract(row.record));
}
async function showPaper(item, artifact, warnings = []) {
    const own = ++selected;
    closePdf();
    header(item.record);
    const actions = make('div',null,'actions');
    const status = make('p',warnings.join('；'),'muted'); status.setAttribute('role','status');
    const label = make('label','移至');
    const folder = make('select');
    if (mode !== 'library') {
        const local = await api.list();
        if (own !== selected) return;
        folders = local.folders;
    }
    folder.append(option('未分类',''),...folders.map(f=>option(f.name,String(f.id))));
    folder.value = item.folder ?? '';
    let currentFolder = folder.value;
    folder.addEventListener('change',async () => {
        folder.disabled = true;
        try { await api.move({id:item.id,folder:folder.value?Number(folder.value):null}); currentFolder=folder.value; if (mode==='library') await refreshLocal(); }
        catch (error) { folder.value=currentFolder; status.textContent=msg(error); }
        finally { folder.disabled=false; }
    });
    label.append(folder); actions.append(label);
    for (const [labelText,downloadMode] of [['下载可读正文','read'],['下载 PDF','pdf'],['归档 TeX 源包','tex']]) actions.append(button(labelText, async () => {
        status.textContent='正在下载…';
        try {
            const result = await api.download({id:item.id,mode:downloadMode});
            if (own === selected) {
                if (mode==='library') await refreshLocal();
                if (own === selected) await showPaper(result.item,result.artifact,result.warnings);
            }
        } catch (error) { if (own===selected) status.textContent=msg(error); }
    }));
    const copies=make('div',null,'actions');
    for (const file of item.artifacts) {
        const caption = `${kindNames[file.kind]} · ${file.revision}`;
        copies.append(file.kind==='tex'?make('span',caption,'muted'):button(caption,()=>showPaper(item,file)));
    }
    detail.append(actions,copies,status);
    const reader=make('div',null,'prose');
    detail.append(reader);
    const available = item.artifacts.find(a=>a.kind==='html') || item.artifacts.find(a=>a.kind==='pdf') || item.artifacts.find(a=>a.kind==='tei');
    const file = artifact?.kind==='tex' ? available : artifact || available;
    if (artifact?.kind==='tex') status.textContent='已归档 TeX 源包；当前版本不执行 TeX 编译。';
    if (!file) { reader.append(abstract(item.record)); return; }
    reader.append(make('p',`${kindNames[file.kind]} · ${file.revision}`,'muted'));
    if (file.kind === 'tei') reader.append(make('p','这是从 PDF 提取的文本，公式、上下标和表格可能失真。请用上方「下载 PDF」或切换到「PDF 原版」核对。','muted'));
    try {
        if (file.kind==='pdf') await openPdf(item.id,file.hash,reader,own);
        else {
            const blocks=await api.read({id:item.id, hash:file.hash, kind:file.kind});
            if (own===selected) {
                const body = make('article', null, 'paper-body');
                for (const block of blocks) body.append(readingBlock(block));
                reader.append(body);
                paperFind.setSource({ scan: value => findInBody(body, value) });
            }
        }
    } catch (error) { if (own===selected) reader.append(make('p',msg(error),'muted')); }
}
function renderMath(node, tex, displayMode) {
    if (!tex || tex.length > 12_000 || !window.katex) return;
    try { window.katex.render(tex, node, { displayMode, trust: false, maxExpand: 400, maxSize: 20 }); }
    catch { node.textContent = tex; }
}
function renderInline(node, block) {
    if (!block.parts) { node.textContent = block.text; return node; }
    for (const part of block.parts) {
        if (typeof part === 'string') node.append(part);
        else {
            const math = make('span', part.tex, 'inline-math');
            renderMath(math, part.tex, false);
            node.append(math);
        }
    }
    return node;
}
function readingTable(block) {
    const scroll = make('div', null, 'paper-table-scroll');
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', block.caption || '论文表格');
    const table = make('table', null, 'paper-table');
    if (block.caption) table.append(make('caption', block.caption, 'paper-caption'));
    let group, section;
    for (const row of block.rows) {
        const tag = row.group === 'thead' || row.group === 'tfoot' ? row.group : 'tbody';
        if (tag !== group) {
            group = tag;
            section = make(group);
            table.append(section);
        }
        const tr = make('tr');
        for (const cell of row.cells) {
            const td = renderInline(make(cell.header ? 'th' : 'td'), cell);
            td.colSpan = cell.colSpan; td.rowSpan = cell.rowSpan;
            if (!cell.header && /^[-+−]?(?:\d+(?:[.,]\d+)*|\.\d+)%?$/.test(cell.text)) td.dataset.number = '';
            tr.append(td);
        }
        section.append(tr);
    }
    scroll.append(table);
    return scroll;
}
function readingBlock(block) {
    if (block.type === 'heading') return renderInline(make(`h${Math.min(5, Math.max(2, Number(block.level) || 2))}`), block);
    if (block.type === 'table') return readingTable(block);
    if (block.type !== 'equation') return renderInline(make('p', null, block.type === 'caption' ? 'paper-caption' : ''), block);
    const row = make('div', null, 'equation');
    const math = make('div', block.text, 'equation-content');
    math.tabIndex = 0;
    math.setAttribute('aria-label', '公式');
    renderMath(math, block.tex, true);
    row.append(math);
    if (block.number) row.append(make('span', block.number, 'equation-number'));
    return row;
}

const vendor = new URL('../../vendor/pdfjs/', import.meta.url).href;
let pdfModule;
async function openPdf(id, hash, reader, own) {
    reader.append(make('p','正在读取本地 PDF…','muted'));
    const [bytes, lib] = await Promise.all([api.pdfBytes({id,hash}), pdfModule ||= import(`${vendor}pdf.min.mjs`)]);
    if (own!==selected) return;
    lib.GlobalWorkerOptions.workerSrc=`${vendor}pdf.worker.min.mjs`;
    const loading=lib.getDocument({data:bytes,cMapUrl:`${vendor}cmaps/`,cMapPacked:true,standardFontDataUrl:`${vendor}standard_fonts/`,iccUrl:`${vendor}iccs/`,wasmUrl:`${vendor}wasm/`,useWasm:false,isEvalSupported:false,maxImageSize:20_000_000,enableXfa:false});
    const session={loading}; pdfSession=session;
    const doc=await loading.promise;
    if (session!==pdfSession) return;
    reader.lastChild.remove();
    const toolbar=make('div',null,'actions'), stage=make('div');
    const marker=make('span'), status=make('p',null,'muted');
    status.setAttribute('role','status');
    let number=1, mixed=false, serial=0;
    const prev=button('上一页',()=>turn(-1)), next=button('下一页',()=>turn(1));
    const source=button('原版',()=>switchMode(false)), regions=button('文字 + 图表',()=>switchMode(true));
    toolbar.append(prev,marker,next,source,regions); reader.append(toolbar,status,stage);
    paperFind.setSource(findInPdf(doc, hit => {
        if (session !== pdfSession) return;
        toolbar.scrollIntoView({ block: 'start' });
        if (hit === number) return;
        number = hit;
        void render();
    }));
    async function turn(delta) { number=Math.max(1,Math.min(doc.numPages,number+delta)); await render(); }
    async function switchMode(value) { mixed=value; await render(); }
    async function render() {
        const version=++serial;
        const pageNumber=number, regionView=mixed;
        const current=()=>session===pdfSession && version===serial;
        session.draw?.cancel();
        marker.textContent=`${pageNumber} / ${doc.numPages}`;
        source.setAttribute('aria-pressed',String(!regionView)); regions.setAttribute('aria-pressed',String(regionView));
        status.textContent='正在加载…'; stage.replaceChildren();
        try {
            const page=await doc.getPage(pageNumber);
            if (!current()) return;
            const base=page.getViewport({scale:1});
            const viewport=page.getViewport({scale:Math.min(2.4,1600/Math.max(base.width,base.height))});
            const canvas=make('canvas'); canvas.width=Math.ceil(viewport.width); canvas.height=Math.ceil(viewport.height);
            const draw=page.render({canvas,viewport}); session.draw=draw;
            await draw.promise;
            if (!current()) return;
            if (!regionView) { stage.append(canvas); status.textContent=''; return; }
            const [textContent, operatorList]=await Promise.all([page.getTextContent(),page.getOperatorList()]);
            if (!current()) return;
            const {blocks}=layoutPdfPage({viewport:base,textContent,operatorList,ops:lib.OPS,pageNumber});
            let pixels=0;
            for (const block of blocks) {
                if (block.type==='text') { stage.append(make('p',block.text,'pdf-text')); continue; }
                const [l,t,r,b]=block.box;
                pixels+=(r-l)*(b-t)*canvas.width*canvas.height;
                if (pixels>4_000_000) continue;
                const fig=make('figure'), crop=cropPdfRegion(canvas,block.box);
                if (!crop) continue;
                fig.append(crop,make('figcaption',block.caption || (block.type==='page-image'?'文本层不足 · 整页回退':`第 ${pageNumber} 页 · 图像候选`)));
                stage.append(fig);
            }
            status.textContent='版面识别为候选结果。未识别的图表或存在疑义的位置，请切回原版核对。';
        } catch (error) { if (current()) status.textContent='处理失败：'+msg(error); }
    }
    await render();
}

async function setMode(value) {
    mode=value; requestNumber++; resetDetail(); query=''; el('query').value='';
    el('discover').setAttribute('aria-pressed',String(value==='discover'));
    el('library').setAttribute('aria-pressed',String(value==='library'));
    el('local').hidden=value!=='library'; el('more').hidden=true; el('results').replaceChildren();
    if (value==='library') await refreshLocal(); else notice('同时检索 OpenAlex 和 arXiv');
}
const on = (id,event,fn) => el(id).addEventListener(event, async evt=>{try { await fn(evt); } catch(error){notice(msg(error));}});
on('search','submit',event=>{event.preventDefault();query=el('query').value.trim();return mode==='discover'?search():refreshLocal();});
on('catalog-toggle','click',()=>{
    const catalog = el('catalog');
    catalog.hidden = !catalog.hidden;
    catalog.parentElement.classList.toggle('reading-only', catalog.hidden);
    el('catalog-toggle').setAttribute('aria-expanded', String(!catalog.hidden));
    el('catalog-toggle').textContent = catalog.hidden ? '显示目录' : '隐藏目录';
});
on('discover','click',()=>setMode('discover'));
on('library','click',()=>setMode('library'));
on('more','click',()=>search(true));
on('folders','change',refreshLocal);
on('new-folder','click',()=>{el('folder-name').value='';el('folder-status').textContent='';el('folder-dialog').showModal();});
on('cancel-folder','click',()=>el('folder-dialog').close());
on('folder-form','submit',async event=>{
    event.preventDefault();
    try { await api.createFolder(el('folder-name').value); el('folder-dialog').close(); await refreshLocal(); }
    catch(error){el('folder-status').textContent=msg(error);}
});
const showKey = status => { el('key-status').textContent=status.warning || (status.configured?'已配置':'未配置'); };
on('settings','click', async ()=>{el('preferences').showModal(); try {showKey(await api.keyStatus());} catch(error){el('key-status').textContent=msg(error);} });
on('credentials','submit',async event=>{
    event.preventDefault();
    const input=el('key'), value=input.value.trim();
    if (!value) { el('key-status').textContent='请输入新密钥，或点击清除'; return; }
    try { showKey(await api.setKey(value)); input.value=''; } catch(error){el('key-status').textContent=msg(error);}
});
on('clear-key','click',async()=>{try{showKey(await api.setKey(''));el('key').value='';}catch(error){el('key-status').textContent=msg(error);}});
window.addEventListener('pagehide',closePdf);
notice('同时检索 OpenAlex 和 arXiv');
