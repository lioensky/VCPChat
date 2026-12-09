import { layoutPdfPage, cropPdfRegion } from '../services/pdfRegionLayout.mjs';
import { setupPaperFind, findInBody, findInPdf } from './paperFind.mjs';

import { reviewIndex } from './indexReview.mjs';
const api = window.scholar;
const el = id => document.getElementById(id);

/* ==========================================================================
   Theme & Electron Titlebar Integration
   ========================================================================== */
const scheme = window.matchMedia('(prefers-color-scheme: light)');
const applyTheme = () => document.body.classList.toggle('light-theme', scheme.matches);
applyTheme();
scheme.addEventListener('change', applyTheme);
if (api.isMac) document.body.classList.add('mac-titlebar');
api.onThemeStylesheetUpdated(revision => {
    if (Number.isSafeInteger(revision)) el('scholar-theme').href = `../../styles/themes.css?v=${revision}`;
});

/* ==========================================================================
   Core Helpers, Toast Notifications & Agent Identity
   ========================================================================== */
const detail = el('detail');
const readingScroll = el('reading-scroll');
const paperFind = setupPaperFind(readingScroll);
const notice = value => { el('notice').textContent = value; };
const msg = error => error?.message?.replace(/^Error invoking remote method 'scholar:request': Error: /, '') || '操作失败';

const make = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (cls) node.className = cls;
    return node;
};

function toast(text, type = 'info', duration = 3200) {
    if (!text) return;
    const stack = el('toast-stack');
    const item = make('div', text, `toast is-${type}`);
    stack.append(item);
    while (stack.children.length > 4) stack.firstElementChild.remove();
    setTimeout(() => item.remove(), duration);
}

function button(text, run, cls = '') {
    const node = make('button', text, cls);
    node.type = 'button';
    node.addEventListener('click', async event => {
        node.disabled = true;
        try { await run(event); }
        catch (error) {
            const errText = msg(error);
            notice(errText);
            toast(errText, 'error');
        } finally {
            node.disabled = false;
        }
    });
    return node;
}

const option = (text, value) => Object.assign(make('option', text), { value });

const AGENT_COLORS = ['#2563eb', '#7c3aed', '#0f766e', '#c2410c', '#b45309', '#be185d', '#4338ca', '#0369a1'];
function agentColor(name = '') {
    let hash = 0;
    for (const ch of String(name)) hash = ((hash << 5) - hash + ch.charCodeAt(0)) | 0;
    return AGENT_COLORS[Math.abs(hash) % AGENT_COLORS.length];
}

function agentAvatar(name = 'AI') {
    const badge = make('div', String(name).trim().slice(0, 1).toUpperCase() || 'A', 'agent-avatar');
    badge.style.background = agentColor(name);
    badge.setAttribute('aria-hidden', 'true');
    return badge;
}

function formatTime(ts) {
    if (!ts) return '';
    const diff = Date.now() - ts;
    if (diff < 60_000) return '刚刚';
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
    const d = new Date(ts);
    const pad = n => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/* ==========================================================================
   Application State
   ========================================================================== */
let mode = 'discover'; // 'discover' | 'library' | 'radar' | 'matrix'
let requestNumber = 0;
let selected = 0;
let page = 1;
let query = '';
let folders = [];
let smartFilter = 'all';
let sourceFilter = 'all';
let librarySort = 'recent';
let studioTab = 'annotations';
let activeRowKey = '';
let currentPaperContext = null;
let pdfSession = null;
let imageObserver = null;
let batchTranslateToken = 0;

let catalogOpen = true;
let studioOpen = true;
let readerFontSize = 'md'; // 'sm' | 'md' | 'lg'
let readerWide = false;
let translationView = 'bilingual'; // 'bilingual' | 'only' | 'source'

let discoverItemsCache = [];
let localItemsCache = [];
const compareBasket = new Set();

const matrixState = {
    dimensions: ['核心方法', '实验与指标', '局限性与适用边界'],
    basis: 'abstract',
    viewMode: 'pivot', // 'pivot' | 'list'
    configCollapsed: false,
    lastResult: null,
    lastTitles: new Map()
};

const activeJobs = { matrix: null, radar: null };

const kindNames = {
    html: '原生正文 · HTML',
    tei: 'PDF 提取稿 · TEI',
    pdf: 'PDF 原版',
    tex: 'TeX 源包'
};

/* ==========================================================================
   Unified Layout & Badge Synchronization (Fixes Grid Misalignments)
   ========================================================================== */
function syncLayout() {
    const isReaderMode = mode === 'discover' || mode === 'library';
    const ws = el('workspace');
    document.body.classList.toggle('mode-full-stage', !isReaderMode);
    ws.classList.toggle('full-view', !isReaderMode);
    ws.classList.toggle('reading-only', isReaderMode && !catalogOpen);
    ws.classList.toggle('studio-hidden', isReaderMode && !studioOpen);

    el('catalog').hidden = !isReaderMode || !catalogOpen;
    el('reader-pane').hidden = !isReaderMode;
    el('studio-pane').hidden = !isReaderMode || !studioOpen;
    el('radar-stage').hidden = mode !== 'radar';
    el('matrix-stage').hidden = mode !== 'matrix';

    el('catalog-toggle').setAttribute('aria-expanded', String(catalogOpen));
    el('studio-toggle').setAttribute('aria-expanded', String(studioOpen));
}

function applyReaderPrefs() {
    document.body.classList.remove('reader-size-sm', 'reader-size-md', 'reader-size-lg');
    document.body.classList.add(`reader-size-${readerFontSize}`);
    document.body.classList.toggle('reader-wide', readerWide);
    document.body.classList.remove('translation-view-only', 'translation-view-source');
    if (translationView === 'only') document.body.classList.add('translation-view-only');
    if (translationView === 'source') document.body.classList.add('translation-view-source');
}
applyReaderPrefs();

function syncMatrixBadge() {
    const badge = el('matrix-badge');
    badge.textContent = String(compareBasket.size);
    badge.hidden = compareBasket.size === 0;
}

function syncRadarBadge(recommendCount) {
    const badge = el('radar-badge');
    badge.textContent = String(recommendCount);
    badge.hidden = !recommendCount;
}

function toggleCompareBasket(paperId, title = '') {
    if (compareBasket.has(paperId)) {
        compareBasket.delete(paperId);
        toast(title ? `已移出对比矩阵：《${title.slice(0, 22)}》` : '已移出对比矩阵', 'info');
    } else {
        if (compareBasket.size >= 6) {
            toast('对比矩阵单次最多支持 6 篇论文，请先移出其他条目', 'warn');
            return false;
        }
        compareBasket.add(paperId);
        toast(title ? `已加入对比矩阵：《${title.slice(0, 22)}》（当前 ${compareBasket.size}/6）` : `已加入对比矩阵（${compareBasket.size}/6）`, 'ok');
    }
    syncMatrixBadge();
    return true;
}

/* ==========================================================================
   PDF & Reader Reset Helpers
   ========================================================================== */
function closePdf() {
    batchTranslateToken++;
    imageObserver?.disconnect();
    imageObserver = null;
    const old = pdfSession;
    pdfSession = null;
    old?.draw?.cancel();
    old?.loading?.destroy().catch(() => {});
}

function renderEmptyHero() {
    const hero = make('div', null, 'empty-hero');
    const icon = make('div', null, 'empty-hero-icon');
    icon.innerHTML = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>';
    hero.append(
        icon,
        make('h2', 'V SCHOLAR · AI 原生学术工作台'),
        make('p', '检索 OpenAlex 与 arXiv、沉浸精读 PDF / MinerU / TeX 精准稿、一键复制上下文召唤家中 Agent 批注审阅，或在雷达与横向对比矩阵中批量筛选文献。')
    );
    const grid = make('div', null, 'empty-quick-grid');
    const cards = [
        ['在线检索论文', '支持关键词、DOI 与 arXiv ID，即时预览并一键入库下载全文', () => { setMode('discover'); el('query').focus(); }],
        ['本地馆藏精读', '管理 PDF 与 AI 精准阅读稿，支持双语对照与段落级校对', () => setMode('library')],
        ['打开订阅雷达', '配置 arXiv / OpenAlex 热点订阅，由 Agent 批量初筛必读论文', () => setMode('radar')],
        ['多篇横向矩阵', '按自定义维度自动抽取 2–6 篇论文的结论与原文依据，导出二维表格', () => setMode('matrix')]
    ];
    for (const [title, desc, fn] of cards) {
        const card = make('button', null, 'empty-quick-card');
        card.type = 'button';
        card.append(make('strong', title), make('span', desc));
        card.addEventListener('click', fn);
        grid.append(card);
    }
    hero.append(grid);
    return hero;
}

function resetDetail() {
    selected++;
    closePdf();
    paperFind.setSource(null);
    currentPaperContext = null;
    activeRowKey = '';
    detail.replaceChildren(renderEmptyHero());
    renderStudio();
}

/* ==========================================================================
   Left Catalog Rendering (Discover & Smart Library)
   ========================================================================== */
const selectedLocalTags = new Map();
const localTagKey = label => label.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
let tagFacetRows = [];
let tagFacetsExpanded = false;

function filterLocalTags(items) {
    if (!selectedLocalTags.size) return items;
    return items.filter(row => {
        const keys = new Set((row.localTags || []).map(localTagKey));
        for (const key of selectedLocalTags.keys()) if (!keys.has(key)) return false;
        return true;
    });
}

function getFilteredLocalItems(items) {
    let list = [...filterLocalTags(items)];
    if (smartFilter === 'offline') list = list.filter(row => row.artifacts.some(a => a.kind !== 'tex'));
    else if (smartFilter === 'edition') list = list.filter(row => (row.readings || []).length > 0);
    else if (smartFilter === 'inbox') list = list.filter(row => !row.artifacts.some(a => a.kind !== 'tex'));

    if (librarySort === 'date') {
        list.sort((a, b) => String(b.record.date || '').localeCompare(String(a.record.date || '')));
    } else if (librarySort === 'title') {
        list.sort((a, b) => String(a.record.title || '').localeCompare(String(b.record.title || '')));
    }
    return list;
}

function getFilteredDiscoverItems(items) {
    if (sourceFilter === 'all') return items;
    return items.filter(row => (row.sources || []).includes(sourceFilter));
}

let multiIndex = false, buildingIndex = false;
const indexSelection = new Set(), deleteSelection = new Set();
async function withdrawPapers(ids) {
    if(buildingIndex || !ids.length) return;
    buildingIndex=true; syncIndexTools();
    try {
        const result=await api.withdraw(ids); if(!result) return;
        for(const id of result.removed) compareBasket.delete(id);
        syncMatrixBadge(); if(result.removed.length) resetDetail();
        if(mode==='library') await refreshLocal();
        toast(`已从馆藏删除 ${result.removed.length}/${ids.length} 篇`+(result.pending?`；${result.pending} 篇清理或归档待完成／核对`:'')+(result.failures.length?`；${result.failures[0].error}`:''),result.pending||result.failures.length?'warn':'ok');
    } finally { buildingIndex=false; syncIndexTools(); }
}
const visiblePicks = new Map();
let displayedLibrary = {items: [], ranked: false};
function syncIndexTools() {
    const all = el('select-all-papers');
    all.hidden = !multiIndex;
    all.disabled = buildingIndex || !visiblePicks.size;
    all.textContent = visiblePicks.size && deleteSelection.size === visiblePicks.size ? '取消全选' : '全选';
    el('build-index').disabled = buildingIndex || !indexSelection.size;
    el('build-index').textContent = buildingIndex ? '构建中…' : `构建索引${indexSelection.size ? ` (${indexSelection.size})` : ''}`;
    el('withdraw-selected').hidden=!multiIndex;
    el('withdraw-selected').disabled=buildingIndex || !deleteSelection.size;
    el('withdraw-selected').textContent=`删除所选（${deleteSelection.size}）…`;
    el('index-multi').disabled = buildingIndex;
    el('index-multi').setAttribute('aria-pressed',String(multiIndex));
}
function showRows(items, local, append = false, ranked = false) {
    const listEl = el('results');
        if (local && !append) displayedLibrary = {items, ranked};
        if (!append) listEl.replaceChildren();
    const filtered = ranked ? (mode === 'library' ? filterLocalTags(items) : items) : local ? getFilteredLocalItems(items) : getFilteredDiscoverItems(items);
        if (!append) { visiblePicks.clear(); indexSelection.clear(); deleteSelection.clear(); syncIndexTools(); }

    if (!append && !filtered.length) {
        listEl.append(make('div', local ? '当前筛选条件下暂无论文，可切换筛选或导入本地 PDF。' : '没有匹配的检索结果，请尝试调整关键词或来源筛选。', 'catalog-empty'));
        return;
    }

    for (const row of filtered) {
        const r = row.record;
        const rowKey = local ? row.id : row.token;
        const li = make('li', null, 'paper-card' + (rowKey === activeRowKey ? ' is-active' : ''));
        li.dataset.rowKey = rowKey;

        const btn = make('button', null, 'paper-card-btn');
        btn.type = 'button';

        const titleNode = make('div', r.title, 'paper-card-title');
        const authorsText = (r.authors || []).slice(0, 3).join('、') + ((r.authors || []).length > 3 ? ' 等' : '');
        const authorsNode = make('div', authorsText || '未知作者', 'paper-card-authors');

        const foot = make('div', null, 'paper-card-foot');
        const pills = make('div', null, 'paper-card-pills');
        if (r.date) pills.append(make('span', r.date.slice(0, 7), 'pill'));
        for (const src of (row.sources || [])) pills.append(make('span', src, 'pill'));
        if (local) {
            if (row.indexNotePath || row.indexPending) pills.append(make('span',row.indexNotePath ? '已入库' : '回执待核对','pill is-saved'));
            if (multiIndex && mode === 'library') {
                const pick = make('input',null,'index-pick'); pick.type = 'checkbox';
                const canIndex=!row.indexNotePath && !row.indexPending && row.artifacts.length>0;
                pick.title = canIndex ? '选择馆藏论文' : '可删除，不参与本次构建索引';
                pick.setAttribute('aria-label',`${pick.title}：${r.title}`);
                pick.addEventListener('change',() => { if(pick.checked){deleteSelection.add(row.id);if(canIndex)indexSelection.add(row.id);}else{deleteSelection.delete(row.id);indexSelection.delete(row.id);} syncIndexTools(); });
                                visiblePicks.set(row.id, {pick, canIndex});
                li.append(pick);
            }
            const hasEdition = (row.readings || []).length > 0;
            const offline = row.artifacts.some(a => a.kind !== 'tex');
            if (hasEdition) pills.append(make('span', 'AI 解析稿', 'pill is-ai'));
            else pills.append(make('span', offline ? '可精读' : '仅书目', offline ? 'pill is-offline' : 'pill'));
        } else if (row.saved) {
            pills.append(make('span', '已收藏', 'pill is-saved'));
        }
        foot.append(pills);

        btn.append(titleNode, authorsNode, foot);
        btn.addEventListener('click', async () => {
            activeRowKey = rowKey;
            listEl.querySelectorAll('.paper-card.is-active').forEach(n => n.classList.remove('is-active'));
            li.classList.add('is-active');
            btn.disabled = true;
            try { await (local ? showPaper(row) : showResult(row)); }
            catch (error) { toast(msg(error), 'error'); }
            finally { btn.disabled = false; }
        });

        if (local) {
            const basketBtn = make('button', compareBasket.has(row.id) ? '✓ 对比' : '+ 对比', 'card-basket-btn' + (compareBasket.has(row.id) ? ' is-in' : ''));
            basketBtn.type = 'button';
            basketBtn.title = '加入或移出横向对比矩阵';
            basketBtn.addEventListener('click', event => {
                event.stopPropagation();
                if (toggleCompareBasket(row.id, r.title)) {
                    const inBasket = compareBasket.has(row.id);
                    basketBtn.textContent = inBasket ? '✓ 对比' : '+ 对比';
                    basketBtn.classList.toggle('is-in', inBasket);
                }
            });
            foot.append(basketBtn);
        }

        li.append(btn);
                listEl.append(li);
    }
    syncIndexTools();
}

function syncTagFacetFold() {
    const list = el('library-tags-list');
    if (!list.clientWidth) return;
    const overflow = [...list.children].map(chip => chip.offsetTop >= 80);
    [...list.children].forEach((chip, i) => chip.classList.toggle('is-folded', !tagFacetsExpanded && overflow[i]));
    const toggle = el('library-tags-toggle');
    toggle.hidden = !tagFacetsExpanded && !overflow.some(Boolean);
    toggle.textContent = tagFacetsExpanded ? '收起' : '展开全部';
    toggle.setAttribute('aria-expanded', String(tagFacetsExpanded));
}

function syncTagFacetSelection() {
    el('library-tags-summary').textContent = selectedLocalTags.size ? `本地标签 · 已选 ${selectedLocalTags.size} 项（同时匹配）` : '本地标签';
    el('library-tags-clear').hidden = !selectedLocalTags.size;
    for (const chip of el('library-tags-list').children) chip.setAttribute('aria-pressed', String(selectedLocalTags.has(chip.dataset.key)));
}

function syncTagFacets(facets = tagFacetRows) {
    tagFacetRows = facets;
    const list = el('library-tags-list');
    const rows = new Map(facets.map(f => [f.key, f]));
    for (const [key, label] of selectedLocalTags) if (!rows.has(key)) rows.set(key, { key, label, count: 0 });
    const focusKey = list.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    el('library-tags').hidden = !rows.size;
    list.replaceChildren(...Array.from(rows.values(), ({key, label, count}) => {
        const chip = make('button', `${label} (${count})`, 'library-tag-chip');
        chip.type = 'button';
        chip.dataset.key = key;
        chip.dataset.label = label;
        chip.title = `${label} · ${count} 篇`;
        return chip;
    }));
    syncTagFacetSelection();
    syncTagFacetFold();
    if (focusKey) [...list.children].find(chip => chip.dataset.key === focusKey)?.focus({preventScroll:true});
}

async function refreshLocal() {
    const own = ++requestNumber;
    const folder = el('folders').value || 'all';
    const result = await api.list({ query, folder });
    if (mode !== 'library' || own !== requestNumber) return;
    folders = result.folders;
    localItemsCache = result.items;
    el('folders').replaceChildren(
        option('全部文件夹', 'all'),
        option('未分类', 'none'),
        ...folders.map(f => option(f.name, String(f.id)))
    );
    el('folders').value = folder;
    syncTagFacets(result.tagFacets);
    const shownCount = getFilteredLocalItems(localItemsCache).length;
    notice([shownCount ? `显示 ${shownCount} / ${result.items.length} 篇本地馆藏` : '当前筛选范围内暂无论文', ...(result.warnings || [])].join(' · '));
    showRows(localItemsCache, true);
}

async function search(append = false) {
    if (!query) { notice('输入标题、主题、DOI 或 arXiv ID'); return; }
    const own = ++requestNumber;
    const next = append ? page + 1 : 1;
    el('more').hidden = true;
    if (!append) {
        discoverItemsCache = [];
        el('results').replaceChildren();
    }
    notice('正在联合检索 OpenAlex 与 arXiv…');
    try {
        const result = await api.search({ query, page: next });
        if (own !== requestNumber || mode !== 'discover') return;
        page = next;
        discoverItemsCache = append ? [...discoverItemsCache, ...result.items] : result.items;
        showRows(discoverItemsCache, false, false);
        notice([`共 ${discoverItemsCache.length} 条结果`, ...result.warnings].join(' · '));
        el('more').hidden = !result.hasMore;
    } catch (error) {
        if (own === requestNumber) {
            notice(msg(error));
            toast(msg(error), 'error');
        }
    }
}

/* ==========================================================================
   AI Context Prompt Builders (AI-Native Bridge for Household Agents)
   ========================================================================== */
function buildAgentPrompt(kind, paperTitle, scope) {
    const locator = JSON.stringify(scope);
    if (kind === 'review') {
        return `请使用 ScholarController 读取论文《${paperTitle}》并发布一份结构化审阅（command=Publish, type=review）。\n定位标识：${locator}\n请重点评估：1) 核心贡献与创新点；2) 方法与实验严谨性；3) 主要局限与复现风险。`;
    }
    if (kind === 'annotate') {
        return `请使用 ScholarController 精读论文《${paperTitle}》，针对其中最关键的 3–5 个核心段落/页码发布批注（command=Publish, type=annotation），并给出方法或公式层面的点评。\n定位标识：${locator}`;
    }
    return locator;
}

async function copyPrompt(kind, paperTitle, scope) {
    const text = buildAgentPrompt(kind, paperTitle, scope);
    await navigator.clipboard.writeText(text);
    const labels = {
        review: '已复制「精读审阅指令」，直接粘贴给 VChat 中的 Agent 即可开始审阅',
        annotate: '已复制「逐段批注指令」，粘贴给 Agent 即可自动在正文生成批注',
        json: '已复制制品定位 JSON'
    };
    toast(labels[kind] || '已复制到剪贴板', 'ok');
}

/* ==========================================================================
   Paper Hero, Discussion & Annotatable Blocks
   ========================================================================== */
let activeTagEditor;
function renderLocalTagEditor(hero, item) {
    const row = make('div', null, 'paper-tags-row local-tag-row');
    const chips = make('div', null, 'local-tag-chips');
    chips.setAttribute('aria-live', 'polite');
    const add = make('button', '+', 'tag-chip tag-add');
    add.type = 'button';
    add.title = '添加本地标签';
    add.setAttribute('aria-label', add.title);
    add.setAttribute('aria-expanded', 'false');
    const form = make('form', null, 'local-tag-form');
    const input = make('input');
    input.placeholder = '输入标签，可用逗号分隔';
    input.setAttribute('aria-label', '新本地标签');
    input.autocomplete = 'off';
    input.maxLength = 2100;
    const submit = make('button', '添加', 'btn-subtle');
    submit.type = 'submit';
    const cancel = make('button', '取消', 'btn-subtle');
    cancel.type = 'button';
    let pending = false, labels = item.localTags || [];
    function toggle(open) {
        form.hidden = !open;
        add.setAttribute('aria-expanded', String(open));
        if (open) input.focus();
        else { input.value = ''; add.focus(); }
    }
    async function write(patch) {
        if (pending) return false;
        pending = true;
        input.readOnly = true;
        submit.disabled = true;
        chips.inert = true;
        try {
            const result = await api.updateLocalTags({ id:item.id, ...patch });
            if (result.failures.length) throw Error(`未保存本地标签：${result.failures[0].error}`);
            return true;
        } catch (error) { toast(msg(error), 'error'); return false; }
        finally { pending = false; input.readOnly = false; submit.disabled = false; chips.inert = false; }
    }
    function draw(next) {
        if (next !== labels && next.length === labels.length && next.every((label, i)=>label === labels[i]) && chips.childElementCount) return;
        labels = next;
        chips.replaceChildren();
        for (const label of labels) {
            const chip = make('span', null, 'tag-chip tag-local');
            const remove = make('button', '×', 'tag-remove');
            remove.type = 'button';
            remove.title = `移除本地标签：${label}`;
            remove.setAttribute('aria-label', remove.title);
            remove.onclick = async () => { if (await write({ remove:[label] }) && row.isConnected) add.focus(); };
            chip.append(make('span', label), remove);
            chips.append(chip);
        }
    }
    add.onclick = () => toggle(form.hidden);
    cancel.onclick = () => toggle(false);
    form.onkeydown = event => { if (event.key === 'Escape' && !event.isComposing) { event.stopPropagation(); toggle(false); } };
    form.onsubmit = async event => {
        event.preventDefault();
        const tags = input.value.split(/[,，;；、]+/u).map(s=>s.trim()).filter(Boolean);
        if (tags.length && await write({ add:tags }) && row.isConnected) toggle(false);
    };
    form.hidden = true;
    form.append(input, submit, cancel);
    row.append(make('span', '本地标签', 'tag-row-label'), chips, add, form);
    hero.append(row);
    activeTagEditor = { id:item.id, row, draw };
    draw(labels);
}

function renderPaperHero(record, extraKicker = [], item = null, keywords = item?.indexTags ?? record.tags) {
    paperFind.setSource(null);
    detail.replaceChildren();
    readingScroll.scrollTop = 0;

    const hero = make('div', null, 'paper-hero');
    const kicker = make('div', null, 'paper-kicker');
    if (record.date) kicker.append(make('span', record.date, 'pill'));
    if (record.arxiv) {
        const chip = make('button', `arXiv:${record.arxiv}`, 'pill is-saved is-clickable');
        chip.type = 'button';
        chip.title = '点击复制 arXiv ID';
        chip.addEventListener('click', async () => {
            await navigator.clipboard.writeText(record.arxiv);
            toast(`已复制 arXiv:${record.arxiv}`, 'ok');
        });
        kicker.append(chip);
    }
    if (record.doi) {
        const chip = make('button', `DOI: ${record.doi}`, 'pill is-clickable');
        chip.type = 'button';
        chip.title = '点击复制 DOI';
        chip.addEventListener('click', async () => {
            await navigator.clipboard.writeText(record.doi);
            toast(`已复制 DOI: ${record.doi}`, 'ok');
        });
        kicker.append(chip);
    }
    for (const badge of extraKicker) kicker.append(badge);

    hero.append(kicker, make('h1', record.title));

    if (record.authors?.length) {
        hero.append(make('div', record.authors.join(' · '), 'paper-authors-row'));
    }
    activeTagEditor = null;
    if (keywords?.length) {
        const tagsRow = make('div', null, 'paper-tags-row');
        tagsRow.append(make('span', '来源关键词／分类', 'tag-row-label'));
        for (const t of keywords) tagsRow.append(make('span', t, 'tag-chip'));
        hero.append(tagsRow);
    }
    if (item) renderLocalTagEditor(hero, item);

    detail.append(hero);
    return hero;
}

function discussionEntry(row) {
    const card = make('article', null, 'scholar-discussion-entry');
    const body = make('div', null, 'entry-body');
    const meta = make('div', null, 'entry-meta');
    meta.append(make('strong', row.author, 'agent-name'));
    if (row.created) meta.append(make('span', formatTime(row.created), 'entry-time'));
    body.append(meta, make('div', row.text, 'scholarly-text'));
    card.append(agentAvatar(row.author), body);
    return card;
}

function wrapAnnotatableBlock(contentNode, blockId) {
    const wrapper = make('div', null, 'annotatable-block');
    wrapper.dataset.blockId = blockId;
    contentNode.classList.add('block-original');
    if (/^H[2-5]$/.test(contentNode.tagName)) wrapper.classList.add('is-heading');
    wrapper.append(contentNode);
    return wrapper;
}

function drawDiscussion(ctx) {
    const { scope, rows, dossier, comments, reader, status } = ctx;
    const reviewCount = rows.filter(row => row.type === 'review').length;
    const commentCount = rows.filter(row => row.type === 'comment').length;
    status.textContent = ctx.error || (scope ? `${scope.kind.toUpperCase()} · ${reviewCount} 条审阅 · ${commentCount} 条评论` : '尚无本地正文');
    status.classList.toggle('is-error', Boolean(ctx.error));

    for (const [host, type, empty] of [
        [dossier, 'review', '尚无 Agent 审阅。点击右上角「复制审阅指令」发给家中 Agent，成果会自动同步到这里。'],
        [comments, 'comment', '尚无 Agent 评论。Agent 通过 ScholarController 发布评论后将实时显示。']
    ]) {
        const cards = rows.filter(row => row.type === type).map(discussionEntry);
        host.replaceChildren(...(cards.length ? cards : [make('p', scope ? empty : '入库并下载正文后，即可召唤 Agent 发布审阅、段落批注与评论。', 'scholar-discussion-empty')]));
    }

    if (scope && scope.kind !== 'pdf') {
        const byTarget = new Map();
        for (const row of rows) if (row.type === 'annotation') {
            if (!byTarget.has(row.target)) byTarget.set(row.target, []);
            byTarget.get(row.target).push(row);
        }
        reader.querySelectorAll('.inline-thread-drawer, .scholar-annotation-trigger').forEach(node => node.remove());
        for (const block of reader.querySelectorAll('.annotatable-block')) {
            const idx = Number(block.dataset.blockId.replace(/^block-/, ''));
            const group = Number.isFinite(idx) ? (byTarget.get(idx) || []) : [];
            block.classList.toggle('has-annotations', group.length > 0);
            if (!group.length) continue;
            const drawer = make('aside', null, 'inline-thread-drawer');
            drawer.hidden = !ctx.openBlocks.has(block.dataset.blockId);
            drawer.append(...group.map(discussionEntry));
            const trigger = button(`AI 批注 · ${group.length}`, () => {
                drawer.hidden = !drawer.hidden;
                if (drawer.hidden) ctx.openBlocks.delete(block.dataset.blockId);
                else ctx.openBlocks.add(block.dataset.blockId);
                trigger.setAttribute('aria-expanded', String(!drawer.hidden));
            }, 'scholar-annotation-trigger');
            trigger.setAttribute('aria-expanded', String(!drawer.hidden));
            block._openThread = () => { if (drawer.hidden) trigger.click(); };
            block.append(trigger, drawer);
        }
    }
    renderStudio();
}

async function refreshDiscussion(ctx, force = false) {
    if (!ctx?.scope || ctx.busy || currentPaperContext !== ctx) return;
    ctx.busy = true;
    try {
        const { items } = await api.listDiscussion({ ...ctx.scope, after: ctx.rows.at(-1)?.seq ?? 0 });
        if (currentPaperContext !== ctx) return;
        const redraw = force || ctx.error || items.length;
        ctx.error = '';
        ctx.rows.push(...items);
        if (redraw) drawDiscussion(ctx);
    } catch (error) {
        if (currentPaperContext === ctx) {
            ctx.error = `讨论读取失败：${msg(error)}`;
            ctx.status.textContent = ctx.error;
            ctx.status.classList.add('is-error');
        }
    } finally { ctx.busy = false; }
}

function beginDiscussion({ scope, editionScope, paperTitle, item, file, edition, reader, outline, own }) {
    const dossier = make('div', null, 'scholar-discussion-list');
    const comments = make('div', null, 'scholar-discussion-list');
    const status = make('p', null, 'scholar-discussion-meta');
    status.setAttribute('role', 'status');

    const ctx = {
        scope,
        editionScope,
        paperTitle,
        item,
        file,
        edition,
        own,
        reader,
        outline,
        dossier,
        comments,
        status,
        rows: [],
        corrections: [],
        openBlocks: new Set()
    };
    currentPaperContext = ctx;

    const review = make('section', null, 'ai-dossier');
    const head = make('div', null, 'ai-dossier-head');
    const heading = make('div', null, 'scholar-discussion-heading');
    heading.append(make('h2', 'AI 审阅'), status);

    const actions = make('div', null, 'scholar-discussion-actions');
    const locatorScope = editionScope || scope;
    if (locatorScope) {
        actions.append(
            button('复制审阅指令', () => copyPrompt('review', paperTitle, locatorScope), 'scholar-discussion-action'),
            button('复制批注指令', () => copyPrompt('annotate', paperTitle, locatorScope), 'scholar-discussion-action')
        );
    }
    if (scope) {
        actions.append(button('刷新', () => refreshDiscussion(ctx, true), 'scholar-discussion-action'));
    }

    const forum = make('section', null, 'paper-comments-section');
    forum.id = 'scholar-comments';
    forum.tabIndex = -1;
    const jump = make('a', '评论区 ↓');
    jump.href = '#scholar-comments';
    jump.addEventListener('click', event => {
        event.preventDefault();
        forum.focus({ preventScroll: true });
        forum.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    actions.append(jump);

    head.append(heading, actions);
    review.append(head, dossier);

    const forumHead = make('div', null, 'ai-dossier-head');
    forumHead.append(make('h2', 'AI 评论区'));
    forum.append(forumHead, comments);

    reader.before(review);
    reader.after(forum);
    drawDiscussion(ctx);
    void refreshDiscussion(ctx);
    if (edition && edition.parser !== 'pandoc-translation') {
        void loadCorrectionsForContext(ctx);
    }
}

async function loadCorrectionsForContext(ctx) {
    if (!ctx?.item || !ctx?.edition || currentPaperContext !== ctx) return;
    try {
        const rows = await api.listCorrections({ id: ctx.item.id, readingId: ctx.edition.id });
        if (currentPaperContext !== ctx) return;
        ctx.corrections = rows;
        renderStudio();
    } catch { /* non-fatal */ }
}

const discussionTimer = setInterval(() => {
    if (document.visibilityState === 'visible' && (mode === 'discover' || mode === 'library')) {
        void refreshDiscussion(currentPaperContext);
    }
}, 3500);
window.addEventListener('pagehide', () => clearInterval(discussionTimer));

function jumpToBlock(blockId) {
    const target = detail.querySelector(`.annotatable-block[data-block-id="${CSS.escape(blockId)}"]`);
    if (!target) return;
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    target.classList.add('is-focused');
    target._openThread?.();
    setTimeout(() => target.classList.remove('is-focused'), 1800);
}

/* ScrollSpy for Right Studio Outline */
let spyRaf = 0;
readingScroll.addEventListener('scroll', () => {
    if (spyRaf || studioTab !== 'outline' || !currentPaperContext?.outline?.length) return;
    spyRaf = requestAnimationFrame(() => {
        spyRaf = 0;
        const containerTop = readingScroll.getBoundingClientRect().top + 110;
        let activeId = currentPaperContext.outline[0]?.id;
        for (const item of currentPaperContext.outline) {
            const node = detail.querySelector(`.annotatable-block[data-block-id="${CSS.escape(item.id)}"]`);
            if (node && node.getBoundingClientRect().top <= containerTop) activeId = item.id;
        }
        el('studio-body').querySelectorAll('.outline-item').forEach(btn => {
            btn.classList.toggle('is-active', btn.dataset.blockId === activeId);
        });
    });
}, { passive: true });

/* ==========================================================================
   Reading Preferences Bar (Typography + Bilingual Controls)
   ========================================================================== */
function createReadingPrefsBar({ isEdition = false, onBatchTranslate = null } = {}) {
    const bar = make('div', null, 'reading-prefs-bar');

    const sizeSeg = make('div', null, 'segmented');
    sizeSeg.setAttribute('role', 'group');
    sizeSeg.setAttribute('aria-label', '正文字号');
    for (const [val, label] of [['sm', '小'], ['md', '中'], ['lg', '大']]) {
        const b = make('button', label);
        b.type = 'button';
        b.setAttribute('aria-pressed', String(readerFontSize === val));
        b.addEventListener('click', () => {
            readerFontSize = val;
            applyReaderPrefs();
            sizeSeg.querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
        });
        sizeSeg.append(b);
    }

    const widthBtn = make('button', readerWide ? '适中宽' : '宽屏', 'btn-subtle');
    widthBtn.type = 'button';
    widthBtn.style.padding = '3px 8px';
    widthBtn.style.fontSize = '11.5px';
    widthBtn.addEventListener('click', () => {
        readerWide = !readerWide;
        applyReaderPrefs();
        widthBtn.textContent = readerWide ? '适中宽' : '宽屏';
    });

    bar.append(sizeSeg, widthBtn);

    if (isEdition) {
        const transSeg = make('div', null, 'segmented');
        transSeg.setAttribute('role', 'group');
        transSeg.setAttribute('aria-label', '译文视图');
        for (const [val, label] of [['bilingual', '双语'], ['only', '仅译文'], ['source', '仅原文']]) {
            const b = make('button', label);
            b.type = 'button';
            b.setAttribute('aria-pressed', String(translationView === val));
            b.addEventListener('click', () => {
                translationView = val;
                applyReaderPrefs();
                transSeg.querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
            });
            transSeg.append(b);
        }
        bar.append(transSeg);

        if (onBatchTranslate) {
            const batchBtn = make('button', '逐段翻译本稿', 'btn-ai');
            batchBtn.type = 'button';
            batchBtn.style.padding = '3.5px 9px';
            batchBtn.style.fontSize = '11.5px';
            let running = false;
            batchBtn.addEventListener('click', async () => {
                if (running) {
                    batchTranslateToken++;
                    running = false;
                    batchBtn.textContent = '逐段翻译本稿';
                    toast('已停止批量翻译', 'info');
                    return;
                }
                running = true;
                const token = ++batchTranslateToken;
                batchBtn.textContent = '停止翻译';
                try {
                    await onBatchTranslate(token, (done, total) => {
                        if (token === batchTranslateToken) batchBtn.textContent = `停止 (${done}/${total})`;
                    });
                } finally {
                    if (token === batchTranslateToken) {
                        running = false;
                        batchBtn.textContent = '逐段翻译本稿';
                    }
                }
            });
            bar.append(batchBtn);
        }
    }
    return bar;
}

/* ==========================================================================
   Abstract, Search Result & Library Paper Views
   ========================================================================== */
function renderAbstractBlock(record) {
    const wrap = make('div', null, 'prose');
    const heading = make('h2', '摘要 · Abstract');
    const p = make('p', record.abstract || '该来源没有提供摘要。');
    wrap.append(heading, wrapAnnotatableBlock(p, 'abstract'));
    return wrap;
}

function showResult(row) {
    const own = ++selected;
    closePdf();
    renderPaperHero(row.record, [make('span', '在线检索预览', 'pill')], null, row.indexTags);

    const toolbar = make('div', null, 'paper-toolbar');
    const leftGroup = make('div', null, 'paper-toolbar-group');
    for (const [label, download, cls] of [
        ['入库并下载可读正文', true, 'btn-primary'],
        [row.saved ? '打开已有馆藏' : '仅收藏书目', false, 'btn-subtle']
    ]) {
        leftGroup.append(button(label, async () => {
            const item = await api.save(row.token);
            if (own !== selected) return;
            if (!download) return showPaper(item);
            toast('已入库，正在获取全文…', 'info');
            try {
                const result = await api.download({ id: item.id, mode: 'read' });
                if (own === selected) await showPaper(result.item, result.artifact, result.warnings);
            } catch (error) {
                if (own === selected) {
                    await showPaper(item);
                    toast(`书目已入库：${msg(error)}`, 'warn');
                }
            }
        }, cls));
    }

    const rightGroup = make('div', null, 'paper-toolbar-group');
    rightGroup.append(button('入库并加入对比矩阵', async () => {
        const item = await api.save(row.token);
        if (own !== selected) return;
        toggleCompareBasket(item.id, item.record.title);
    }));
    toolbar.append(leftGroup, rightGroup);

    const reader = renderAbstractBlock(row.record);
    detail.append(toolbar, reader);
    beginDiscussion({
        scope: null,
        editionScope: null,
        paperTitle: row.record.title,
        reader,
        outline: [{ id: 'abstract', text: '摘要 · Abstract', level: 2 }],
        own
    });
}

async function showPaper(item, artifact, warnings = [], edition = null, startPage = 1) {
    const own = ++selected;
    closePdf();
    currentPaperContext = null;
    renderStudio();

    const badges = [
        make('span', item.artifacts.some(a => a.kind !== 'tex') ? '本地已缓存' : '本地书目', 'pill is-offline')
    ];
    if (edition) badges.push(make('span', edition.parser === 'pandoc-translation' ? 'TeX 译稿' : 'AI 精准阅读稿', 'pill is-ai'));
    renderPaperHero(item.record, badges, item);

    const toolbar = make('div', null, 'paper-toolbar');
    const leftGroup = make('div', null, 'paper-toolbar-group');
    const rightGroup = make('div', null, 'paper-toolbar-group');

    const status = make('div', warnings.join('；'), 'inline-status-banner' + (warnings.length ? ' is-warn' : ''));
    status.setAttribute('role', 'status');

    const folder = make('select');
    folder.setAttribute('aria-label', '移至文件夹');
    if (mode !== 'library') {
        const local = await api.list();
        if (own !== selected) return;
        folders = local.folders;
    }
    folder.append(option('📁 未分类', ''), ...folders.map(f => option(`📁 ${f.name}`, String(f.id))));
    folder.value = item.folder ?? '';
    let currentFolder = folder.value;
    folder.addEventListener('change', async () => {
        folder.disabled = true;
        try {
            await api.move({ id: item.id, folder: folder.value ? Number(folder.value) : null });
            currentFolder = folder.value;
            toast('已更新文件夹分类', 'ok');
            if (mode === 'library') await refreshLocal();
        } catch (error) {
            folder.value = currentFolder;
            toast(msg(error), 'error');
        } finally { folder.disabled = false; }
    });

    const basketBtn = make('button', compareBasket.has(item.id) ? '✓ 已在对比矩阵' : '+ 加入对比矩阵', compareBasket.has(item.id) ? 'btn-ai' : 'btn-subtle');
    basketBtn.type = 'button';
    basketBtn.addEventListener('click', () => {
        if (toggleCompareBasket(item.id, item.record.title)) {
            const inBasket = compareBasket.has(item.id);
            basketBtn.textContent = inBasket ? '✓ 已在对比矩阵' : '+ 加入对比矩阵';
            basketBtn.className = inBasket ? 'btn-ai' : 'btn-subtle';
            if (mode === 'library') showRows(localItemsCache, true);
        }
    });

    leftGroup.append(button('从馆藏删除…',()=>withdrawPapers([item.id]),'btn-subtle'));
    leftGroup.append(folder, basketBtn, button('本地目录', async () => {
        await api.openPaperFolder({ id: item.id });
    }, 'btn-subtle'));

    if (item.record.source !== 'local') {
        for (const [labelText, downloadMode, cls] of [
            ['下载可读正文', 'read', 'btn-primary'],
            ['下载 PDF', 'pdf', 'btn-subtle'],
            ['归档 TeX', 'tex', 'btn-subtle']
        ]) {
            rightGroup.append(button(labelText, async () => {
                status.className = 'inline-status-banner';
                status.textContent = `正在${labelText}…`;
                try {
                    const result = await api.download({ id: item.id, mode: downloadMode });
                    if (own === selected) {
                        toast(`${labelText}完成`, 'ok');
                        if (mode === 'library') await refreshLocal();
                        if (own === selected) await showPaper(result.item, result.artifact, result.warnings);
                    }
                } catch (error) {
                    if (own === selected) {
                        status.className = 'inline-status-banner is-error';
                        status.textContent = msg(error);
                    }
                }
            }, cls));
        }
    }

    const available = item.artifacts.find(a => a.kind === 'html')
        || item.artifacts.find(a => a.kind === 'pdf')
        || item.artifacts.find(a => a.kind === 'tei');
    const file = artifact?.kind === 'tex' && !edition ? available : artifact || available;

    if (file?.kind === 'pdf' && !(item.readings || []).some(r => r.hash === file.hash && r.parser === 'mineru')) {
        rightGroup.append(button('MinerU 精准解析', async () => {
            const credential = await api.mineruKeyStatus();
            if (own !== selected) return;
            if (!credential.configured) {
                toast('请先在设置中填写 MinerU API Token', 'warn');
                el('settings').click();
                el('mineru-key').focus();
                return;
            }
            status.className = 'inline-status-banner';
            status.textContent = '等待确认或正在调用 MinerU 精准解析…';
            const updated = await api.parsePdf({ id: item.id, hash: file.hash });
            if (own !== selected) return;
            if (!updated) { status.textContent = ''; return; }
            toast('MinerU 精准解析完成', 'ok');
            await showPaper(updated, file, [], updated.readings.find(r => r.hash === file.hash && r.parser === 'mineru'));
        }, 'btn-ai'));
    }

    if (file?.kind === 'tex' && edition?.parser === 'pandoc') {
        rightGroup.append(button('生成 TeX 译稿', async () => {
            status.className = 'inline-status-banner';
            status.textContent = '等待确认或正在生成 TeX 逐段译稿…';
            const updated = await api.translateTex({ id: item.id, hash: file.hash });
            if (own !== selected) return;
            if (!updated) { status.textContent = ''; return; }
            toast('TeX 译稿已生成', 'ok');
            await showPaper(updated, file, [], updated.readings.find(r => r.hash === file.hash && r.parser === 'pandoc-translation'));
        }, 'btn-ai'));
    }

    toolbar.append(leftGroup, rightGroup);

    // Artifact & Edition Switcher Bar
    const artifactBar = make('div', null, 'artifact-bar');
    const pillsWrap = make('div', null, 'artifact-pills');
    for (const f of item.artifacts) {
        const caption = `${kindNames[f.kind]} · ${f.revision}`;
        if (f.kind === 'tex') {
            pillsWrap.append(button(`${caption} → 转阅读稿`, async () => {
                status.className = 'inline-status-banner';
                status.textContent = '正在用 Pandoc 转换 TeX 源包…';
                const updated = await api.parseTex({ id: item.id, hash: f.hash });
                if (own === selected) {
                    toast('Pandoc 转换完成', 'ok');
                    await showPaper(updated, f, [], updated.readings.find(r => r.hash === f.hash && r.parser === 'pandoc'));
                }
            }, 'artifact-pill'));
        } else {
            const isCurrent = !edition && file && f.hash === file.hash && f.kind === file.kind;
            pillsWrap.append(button(caption, () => showPaper(item, f), 'artifact-pill' + (isCurrent ? ' is-current' : '')));
        }
    }
    for (const reading of item.readings || []) {
        const source = item.artifacts.find(a => a.hash === reading.hash && a.kind === reading.kind);
        if (source) {
            const label = reading.parser === 'pandoc-translation' ? 'TeX 译稿' : reading.parser === 'corrected' ? '校对版阅读稿' : reading.kind === 'tex' ? 'TeX 阅读稿' : 'MinerU 精准稿';
            pillsWrap.append(button(`${label} · ${source.revision}`, () => showPaper(item, source, [], reading), 'artifact-pill' + (edition?.id === reading.id ? ' is-current' : '')));
        }
    }
    artifactBar.append(pillsWrap);

    const reader = make('div', null, 'prose');
    detail.append(toolbar, artifactBar, status, reader);

    const outlineItems = [];
    const translatableRunners = [];

    if (artifact?.kind === 'tex' && !edition) {
        status.className = 'inline-status-banner is-warn';
        status.textContent = '已归档 TeX 源包；点击上方「→ 转阅读稿」可使用 Pandoc 转换为结构化阅读稿。';
    }

    if (!file) {
        reader.append(renderAbstractBlock(item.record));
        outlineItems.push({ id: 'abstract', text: '摘要 · Abstract', level: 2 });
    } else {
        if (file.kind === 'tei' && !edition) {
            status.className = 'inline-status-banner is-warn';
            status.textContent = '当前为 PDF 提取稿（TEI），公式与表格可能存在偏差；建议切换到 PDF 原版或使用 MinerU 精准解析。';
        }
        try {
            if (edition || ['tei','html'].includes(file.kind)) {
                const scope = edition ? {id:item.id, readingId:edition.id} : {id:item.id,kind:file.kind,hash:file.hash};
                const {blocks,cached} = await api.translationView(scope);
                if (own !== selected) return;
                const body = make('article', null, 'paper-body edition-body');
                let active = null, previousPage = null;
                const loaders = new WeakMap();
                imageObserver = new IntersectionObserver((entries, observer) => {
                    for (const { isIntersecting, target } of entries) {
                        if (isIntersecting) { observer.unobserve(target); void loaders.get(target)?.(); }
                    }
                }, { rootMargin: '400px' });

                for (const block of blocks) {
                    const anchor = edition ? block.id : `block-${block.id.slice(1)}`;
                    const node = wrapAnnotatableBlock(readingBlock(block), anchor);
                    if (block.page && block.page !== previousPage) {
                        body.append(button(`第 ${block.page} 页 · 查看 PDF 原版`, () => showPaper(item, file, [], null, block.page), 'edition-page'));
                    }
                    previousPage = block.page;
                    node.dataset.kind = block.type;

                    if (block.image) {
                        const figure = make('figure', null, 'edition-figure');
                        const image = make('img');
                        image.alt = block.text || '论文插图';
                        const load = async () => {
                            try {
                                const { bytes, mime } = await api.readingImage({ ...scope, image: block.image });
                                if (own !== selected || !figure.isConnected) return;
                                const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
                                try { image.src = url; await image.decode(); } finally { URL.revokeObjectURL(url); }
                                if (own !== selected || !figure.isConnected) return;
                                let turns = 0;
                                const rotate = button('旋转 90°', () => {
                                    turns = (turns + 1) % 4;
                                    if (!turns) { figure.firstElementChild.replaceWith(image); return; }
                                    const canvas = make('canvas');
                                    const ratio = Math.min(1, 3000 / Math.max(image.naturalWidth, image.naturalHeight));
                                    const w = Math.max(1, Math.round(image.naturalWidth * ratio));
                                    const h = Math.max(1, Math.round(image.naturalHeight * ratio));
                                    canvas.width = turns % 2 ? h : w;
                                    canvas.height = turns % 2 ? w : h;
                                    canvas.setAttribute('role', 'img');
                                    canvas.setAttribute('aria-label', image.alt);
                                    const ctx = canvas.getContext('2d');
                                    ctx.translate(canvas.width / 2, canvas.height / 2);
                                    ctx.rotate(turns * Math.PI / 2);
                                    ctx.drawImage(image, -w / 2, -h / 2, w, h);
                                    figure.firstElementChild.replaceWith(canvas);
                                }, 'btn-subtle');
                                figure.replaceChildren(image, rotate);
                            } catch {
                                if (own === selected) figure.replaceChildren(button('图像未加载 · 重试', load, 'btn-subtle'));
                            }
                        };
                        figure.textContent = '载入插图…';
                        node.append(figure);
                        loaders.set(figure, load);
                        imageObserver.observe(figure);
                    }

                    const tools = make('div', null, 'selection-tools');
                    let hasTools = false;

                    if (block.text?.trim() && block.text.length <= 12000 && ['paragraph', 'heading', 'figure', 'caption'].includes(block.type)) {
                        hasTools = true;
                        const translation = make('p', null, 'paper-translation');
                        const params = { ...scope, blockId: block.id, language: 'zh-CN' };
                        let busy = false;
                        let hasTranslated = false;

                        const runTranslate = async (refresh = false) => {
                            if (busy) return;
                            busy = true;
                            translateBtn.disabled = againBtn.disabled = true;
                            translateBtn.textContent = '翻译中…';
                            try {
                                const result = await api.translateBlock({ ...params, cachedOnly: false, refresh });
                                if (own !== selected) return;
                                current = result;
                                editBtn.hidden = false;
                                translation.replaceChildren();
                                renderInline(translation, { text: result.revision ?? result.text });
                                translation.hidden = false;
                                hasTranslated = true;
                                node.classList.add('has-translation');
                                translateBtn.textContent = '收起译文';
                                againBtn.hidden = false;
                            } catch (error) {
                                if (own === selected) toast(msg(error), 'error');
                                translateBtn.textContent = hasTranslated ? '收起译文' : '翻译';
                            } finally {
                                busy = false;
                                translateBtn.disabled = againBtn.disabled = false;
                            }
                        };

                        const translateBtn = make('button', '翻译');
                        translateBtn.type = 'button';
                        translateBtn.addEventListener('click', () => {
                            if (hasTranslated && !translation.hidden) {
                                translation.hidden = true;
                                node.classList.remove('has-translation');
                                translateBtn.textContent = '显示译文';
                            } else if (hasTranslated && translation.hidden) {
                                translation.hidden = false;
                                node.classList.add('has-translation');
                                translateBtn.textContent = '收起译文';
                            } else {
                                void runTranslate(false);
                            }
                        });

                        const againBtn = make('button', '重译');
                        againBtn.type = 'button';
                        againBtn.hidden = true;
                        againBtn.addEventListener('click', () => void runTranslate(true));

                        let current = cached[block.id];
                        const editor = make('div', null, 'edition-tool'); editor.hidden = true;
                        const draft = make('textarea'); draft.maxLength=24000; draft.setAttribute('aria-label','校订译文');
                        let before;
                        const editBtn=button('校订译文',()=>{before=current.revision ?? current.text; draft.value=before; editor.hidden=false; draft.focus();});
                        editBtn.hidden=!current;
                        editor.append(draft,button('保存校订',async()=>{
                            const saved=await api.translateBlock({...params,before,revision:draft.value});
                            if(own!==selected)return;
                            current=saved; translation.replaceChildren(); renderInline(translation,{text:saved.revision}); editor.hidden=true;
                        },'btn-primary'),button('取消',()=>{editor.hidden=true;}));
                        if(current){renderInline(translation,{text:current.revision ?? current.text}); hasTranslated=true; node.classList.add('has-translation'); againBtn.hidden=false; translateBtn.textContent='收起译文';}
                        tools.append(translateBtn, againBtn, editBtn); node.append(editor);
                        node.append(translation);
                        translatableRunners.push({ isDone: () => hasTranslated, run: () => runTranslate(false) });
                    }

                    if (edition && edition.parser !== 'pandoc-translation' && block.type === 'paragraph' && block.text?.length <= 4000 && !block.parts) {
                        hasTools = true;
                        const editor = make('div', null, 'edition-tool');
                        editor.hidden = true;
                        const after = make('textarea');
                        after.value = block.text;
                        after.maxLength = 4000;
                        after.setAttribute('aria-label', '校对后的段落');
                        const foot = make('div', null, 'edition-tool-foot');
                        const reason = make('input');
                        reason.placeholder = '校对理由（如原页码、OCR 误识别处）';
                        reason.setAttribute('aria-label', '校对理由');
                        const cancelEdit = make('button', '取消', 'btn-subtle');
                        cancelEdit.type = 'button';
                        cancelEdit.addEventListener('click', () => { editor.hidden = true; });
                        const submitEdit = button('提交校对提案', async () => {
                            await api.proposeCorrection({ ...scope, blockId: block.id, after: after.value, reason: reason.value, author: '本地读者' });
                            if (own === selected) {
                                editor.hidden = true;
                                reason.value = '';
                                toast('校对提案已提交，可在右侧「AI 与校对」中审阅', 'ok');
                                void loadCorrectionsForContext(currentPaperContext);
                            }
                        }, 'btn-primary');
                        foot.append(reason, cancelEdit, submitEdit);
                        editor.append(after, foot);

                        const correctBtn = make('button', '校对');
                        correctBtn.type = 'button';
                        correctBtn.addEventListener('click', () => {
                            editor.hidden = !editor.hidden;
                            if (!editor.hidden) after.focus();
                        });
                        tools.append(correctBtn);
                        node.append(editor);
                    }

                    if (hasTools) {
                        node.prepend(tools);
                        node.tabIndex = 0;
                        const select = () => {
                            active?.classList.remove('block-selected');
                            active = node;
                            node.classList.add('block-selected');
                        };
                        node.addEventListener('focusin', select);
                        node.addEventListener('click', select);
                    }

                    if (block.type === 'heading') outlineItems.push({ id: anchor, text: block.text, level: Math.min(4,Math.max(2,Number(block.level)||2)) });
                    body.append(node);
                }

                artifactBar.append(createReadingPrefsBar({
                    isEdition: true,
                    onBatchTranslate: async (token, onProgress) => {
                        const pending = translatableRunners.filter(r => !r.isDone());
                        if (!pending.length) { toast('所有可翻译段落已完成翻译', 'ok'); return; }
                        let done = 0;
                        for (const runner of pending) {
                            if (token !== batchTranslateToken || own !== selected) break;
                            await runner.run();
                            done++;
                            onProgress(done, pending.length);
                        }
                        if (token === batchTranslateToken && own === selected) toast(`批量翻译完成（${done} 段）`, 'ok');
                    }
                }));
                reader.append(body);
                paperFind.setSource({ scan: value => findInBody(body, value) });
            } else if (file.kind === 'pdf') {
                await openPdf(item.id, file.hash, reader, own, startPage);
            }
        } catch (error) {
            if (own === selected) reader.append(make('p', msg(error), 'inline-status-banner is-error'));
        }
    }

    if (own === selected) {
        beginDiscussion({
            scope: file && !edition ? { id: item.id, hash: file.hash, kind: file.kind } : null,
            editionScope: file && edition ? { id: item.id, hash: file.hash, kind: file.kind, readingId: edition.id } : null,
            paperTitle: item.record.title,
            item,
            file,
            edition,
            reader,
            outline: outlineItems,
            own
        });
    }
}

/* ==========================================================================
   Structured Math, Inline, Table & Upgraded PDF Renderers
   ========================================================================== */
function renderMath(node, tex, displayMode) {
    if (!tex || tex.length > 12_000 || !window.katex) return;
    try { window.katex.render(tex, node, { displayMode, trust: false, maxExpand: 400, maxSize: 20 }); }
    catch { node.textContent = tex; }
}

function renderInline(node, block) {
    if (!block.parts) {
        const text = block.text || '';
        let offset = 0;
        for (const m of text.matchAll(/<(sup|sub)>([^<>\n]{1,160})<\/\1>|(?<![\\$])\$(?!\$)([^$\n]+?)\$(?!\$)/gi)) {
            node.append(text.slice(offset, m.index));
            if (m[1]) node.append(make(m[1].toLowerCase(), m[2]));
            else { const span = make('span', m[0], 'inline-math'); renderMath(span, m[3], false); node.append(span); }
            offset = m.index + m[0].length;
        }
        node.append(text.slice(offset));
        return node;
    }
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
            td.colSpan = cell.colSpan;
            td.rowSpan = cell.rowSpan;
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
    if (block.type === 'table' && Array.isArray(block.rows)) return readingTable(block);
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
const pdfPageCounts = [1, 2, 3, 5];
const pdfPagesKey = 'scholar.pdfPagesPerView';
let pdfPagesPerView = 3;
try {
    const saved = Number(localStorage.getItem(pdfPagesKey));
    if (pdfPageCounts.includes(saved)) pdfPagesPerView = saved;
} catch { /* use default if local preferences are unavailable */ }
async function openPdf(id, hash, reader, own, startPage = 1) {
    reader.append(make('p', '正在读取本地 PDF…', 'muted'));
    const [bytes, lib] = await Promise.all([api.pdfBytes({ id, hash }), pdfModule ||= import(`${vendor}pdf.min.mjs`)]);
    if (own !== selected) return;
    lib.GlobalWorkerOptions.workerSrc = `${vendor}pdf.worker.min.mjs`;
    const loading = lib.getDocument({
        data: bytes,
        cMapUrl: `${vendor}cmaps/`,
        cMapPacked: true,
        standardFontDataUrl: `${vendor}standard_fonts/`,
        iccUrl: `${vendor}iccs/`,
        wasmUrl: `${vendor}wasm/`,
        useWasm: false,
        isEvalSupported: false,
        maxImageSize: 20_000_000,
        enableXfa: false
    });
    const session = { loading };
    pdfSession = session;
    const doc = await loading.promise;
    if (session !== pdfSession) return;
    reader.lastChild.remove();

    const toolbar = make('div', null, 'pdf-toolbar');
    const stage = make('div', null, 'pdf-stage');
    const status = make('div', '', 'inline-status-banner');
    status.setAttribute('role', 'status');

    let number = Math.max(1, Math.min(doc.numPages, startPage));
    let mixed = false;
    let zoomFactor = 1;
    let serial = 0;

    const prev = button('← 上一页', () => turn(-1), 'btn-subtle');
    const next = button('下一页 →', () => turn(1), 'btn-subtle');
    const range = make('span', '', 'pill');
    range.setAttribute('aria-live', 'polite');
    const pageInput = make('input');
    pageInput.type = 'number';
    pageInput.min = '1';
    pageInput.max = String(doc.numPages);
    pageInput.value = String(number);
    pageInput.setAttribute('aria-label', '跳转页码');
    pageInput.addEventListener('change', () => {
        const target = Math.max(1, Math.min(doc.numPages, Math.trunc(Number(pageInput.value)) || 1));
        if (target !== number) { number = target; void render(); }
        else pageInput.value = String(number);
    });
    const pageWrap = make('span', null, 'pdf-page-jump');
    pageWrap.append(pageInput, make('span', `/ ${doc.numPages}`));

    const zoomLabel = make('span', '100%', 'pill');
    const zoomOut = button('−', () => setZoom(zoomFactor - 0.15), 'btn-subtle');
    const zoomIn = button('+', () => setZoom(zoomFactor + 0.15), 'btn-subtle');
    const zoomReset = button('适应', () => setZoom(1), 'btn-subtle');

    const modeSeg = make('div', null, 'segmented');
    const sourceBtn = make('button', 'PDF 原版');
    const regionsBtn = make('button', '文字 + 图表提取');
    sourceBtn.type = regionsBtn.type = 'button';
    sourceBtn.addEventListener('click', () => switchMode(false));
    regionsBtn.addEventListener('click', () => switchMode(true));
    modeSeg.append(sourceBtn, regionsBtn);

    const g1 = make('div', null, 'paper-toolbar-group'); g1.append(prev, pageWrap, next, range);
    const g2 = make('div', null, 'paper-toolbar-group'); g2.append(zoomOut, zoomLabel, zoomIn, zoomReset);
    toolbar.append(g1, g2, modeSeg);
    reader.append(toolbar, status, stage);

    paperFind.setSource(findInPdf(doc, hit => {
        if (session !== pdfSession) return;
        toolbar.scrollIntoView({ block: 'start' });
        if (hit === number) return;
        number = hit;
        void render();
    }));

    session.jumpToPage = async page => {
        if (page > doc.numPages) throw new Error('批注页码超出当前 PDF 范围');
        toolbar.scrollIntoView({ behavior: 'smooth', block: 'start' });
        number = page;
        await render();
    };
    session.turn = delta => turn(delta);
    session.refreshPages = render;

    async function turn(delta) {
        const target = number + delta * pdfPagesPerView;
        if (target > doc.numPages || number <= 1 && delta < 0) return;
        number = Math.max(1, target);
        toolbar.scrollIntoView({ block: 'start' });
        await render();
    }
    async function setZoom(val) {
        zoomFactor = Math.max(0.6, Math.min(2.0, Math.round(val * 100) / 100));
        zoomLabel.textContent = `${Math.round(zoomFactor * 100)}%`;
        await render();
    }
    async function switchMode(value) { mixed = value; await render(); }

    async function render() {
        const version = ++serial;
        const first = number, last = Math.min(doc.numPages, first + pdfPagesPerView - 1), regionView = mixed;
        const current = () => session === pdfSession && version === serial;
        session.draw?.cancel();
        pageInput.value = String(first);
        prev.disabled = first <= 1;
        next.disabled = last >= doc.numPages;
        prev.textContent = pdfPagesPerView === 1 ? '← 上一页' : '← 上一组';
        next.textContent = pdfPagesPerView === 1 ? '下一页 →' : '下一组 →';
        range.textContent = first === last ? `第 ${first} 页` : `第 ${first}–${last} 页`;
        sourceBtn.setAttribute('aria-pressed', String(!regionView));
        regionsBtn.setAttribute('aria-pressed', String(regionView));
        status.className = 'inline-status-banner';
        status.textContent = '正在渲染页面…';
        stage.replaceChildren();
        try {
            for (let pageNumber = first; pageNumber <= last; pageNumber++) {
                const pdfPage = await doc.getPage(pageNumber);
                if (!current()) return;
                const base = pdfPage.getViewport({ scale: 1 });
                const fitScale = Math.min(2.4, (1500 / Math.max(base.width, base.height)) * zoomFactor);
                const viewport = pdfPage.getViewport({ scale: fitScale });
                const canvas = make('canvas');
                canvas.width = Math.ceil(viewport.width);
                canvas.height = Math.ceil(viewport.height);
                if (zoomFactor !== 1) canvas.style.width = `${Math.round(base.width * 1.15 * zoomFactor)}px`;
                const draw = pdfPage.render({ canvas, viewport });
                session.draw = draw;
                await draw.promise;
                if (!current()) return;
                session.draw = null;
                const page = make('section', null, 'pdf-view-page');
                page.dataset.pdfPage = String(pageNumber);
                if (first !== last) page.append(make('h3', `第 ${pageNumber} 页`, 'pdf-view-page-label'));
                if (!regionView) page.append(canvas);
                else {
                    const [textContent, operatorList] = await Promise.all([pdfPage.getTextContent(), pdfPage.getOperatorList()]);
                    if (!current()) return;
                    const { blocks } = layoutPdfPage({ viewport: base, textContent, operatorList, ops: lib.OPS, pageNumber });
                    let pixels = 0;
                    for (const block of blocks) {
                        if (block.type === 'text') { page.append(make('p', block.text, 'pdf-text')); continue; }
                        const [l, t, r, b] = block.box;
                        pixels += (r - l) * (b - t) * canvas.width * canvas.height;
                        if (pixels > 4_000_000) continue;
                        const crop = cropPdfRegion(canvas, block.box);
                        if (!crop) continue;
                        const fig = make('figure');
                        fig.append(crop, make('figcaption', block.caption || (block.type === 'page-image' ? '文本层不足 · 整页回退' : `第 ${pageNumber} 页 · 图像候选`)));
                        page.append(fig);
                    }
                }
                stage.append(page);
            }
            status.className = 'inline-status-banner' + (regionView ? ' is-warn' : '');
            status.textContent = regionView ? '版面识别为候选结果。未识别的图表或公式疑义，请切回 PDF 原版核对。' : '';
        } catch (error) {
            if (current()) {
                status.className = 'inline-status-banner is-error';
                status.textContent = '处理失败：' + msg(error);
            }
        }
    }
    await render();
}

/* ==========================================================================
   Zone 3: Right AI Agent Studio (Annotations / Outline / AI & Corrections)
   ========================================================================== */
function renderStudio() {
    const body = el('studio-body');
    body.replaceChildren();
    document.querySelectorAll('.studio-tab').forEach(btn => {
        btn.setAttribute('aria-selected', String(btn.dataset.studioTab === studioTab));
    });

    const annCountEl = el('studio-ann-count');
    const revCountEl = el('studio-rev-count');

    if (!currentPaperContext) {
        annCountEl.hidden = true;
        revCountEl.hidden = true;
        body.append(make('div', '在左侧选择一篇论文后，这里将展示 Agent 段落批注、章节大纲、AI 快捷指令与校对提案队列。', 'catalog-empty'));
        return;
    }

    const { rows, outline, scope, editionScope, paperTitle, corrections = [], item, file, edition, own } = currentPaperContext;
    const notes = rows.filter(row => row.type === 'annotation');
    const openCorrections = corrections.filter(c => c.status === 'open');

    annCountEl.textContent = String(notes.length);
    annCountEl.hidden = notes.length === 0;
    revCountEl.textContent = String(openCorrections.length);
    revCountEl.hidden = openCorrections.length === 0;

    if (studioTab === 'outline') {
        if (!outline.length) {
            body.append(make('div', '当前视图暂未解析出结构化章节大纲（PDF 原版可先使用 MinerU 精准解析生成结构化大纲）。', 'catalog-empty'));
            return;
        }
        for (const itemNode of outline) {
            const btn = button(itemNode.text, () => jumpToBlock(itemNode.id), `outline-item level-${itemNode.level}`);
            btn.dataset.blockId = itemNode.id;
            body.append(btn);
        }
        return;
    }

    if (studioTab === 'annotations') {
        if (!notes.length) {
            const emptyCard = make('div', null, 'prompt-bridge-card');
            emptyCard.append(
                make('h4', '暂无 Agent 段落批注'),
                make('p', scope ? '复制下方指令发给 VChat 中的 Agent，Agent 将通过 ScholarController 精读并在对应正文块生成批注。' : '下载可读正文后即可让 Agent 发布段落级或页码级批注。')
            );
            if (scope) {
                const acts = make('div', null, 'prompt-actions');
                acts.append(button('复制「逐段批注指令」 →', () => copyPrompt('annotate', paperTitle, scope), 'btn-ai'));
                emptyCard.append(acts);
            }
            body.append(emptyCard);
            return;
        }
        for (const row of notes) {
            const card = make('div', null, 'studio-card');
            const isPdf = scope?.kind === 'pdf';
            const jumpBtn = button(isPdf ? `第 ${row.target} 页 ↗` : `正文块 #${row.target} ↗`, () => {
                if (isPdf) return pdfSession?.jumpToPage?.(row.target);
                jumpToBlock(`block-${row.target}`);
            }, 'studio-card-quote');
            card.append(jumpBtn, discussionEntry(row));
            body.append(card);
        }
        return;
    }

    // Tab 3: AI Bridge & Corrections Queue
    const locator = editionScope || scope;
    const bridge = make('div', null, 'prompt-bridge-card');
    bridge.append(
        make('h4', '召唤家中 Agent 伴读'),
        make('p', locator ? '一键复制包含当前版本定位的指令，粘贴到 VChat 对话中即可让 Agent 精读、批注或提交校对。' : '请先将论文入库并下载正文，以生成 Agent 可读定位标识。')
    );
    if (locator) {
        const acts = make('div', null, 'prompt-actions');
        acts.append(
            button('复制「精读审阅」指令', () => copyPrompt('review', paperTitle, locator), 'btn-ai'),
            button('复制「逐段批注」指令', () => copyPrompt('annotate', paperTitle, locator), 'btn-subtle'),
            button('复制原始定位 JSON', () => copyPrompt('json', paperTitle, locator), 'btn-ghost')
        );
        bridge.append(acts);
    }
    body.append(bridge);

    if (edition && edition.parser !== 'pandoc-translation') {
        const head = make('div', null, 'studio-section-title');
        head.append(make('span', `校对提案 (${corrections.length})`), button('刷新', () => loadCorrectionsForContext(currentPaperContext), 'btn-ghost'));
        body.append(head);

        if (!corrections.length) {
            body.append(make('p', '暂无校对提案。点击正文任意段落右上角「校对」即可提交修正。', 'muted'));
        }
        for (const row of corrections) {
            const card = make('div', null, 'diff-card');
            const top = make('div', null, 'diff-head');
            const statusLabels = { open: '待审阅', accepted: '已接受', rejected: '已拒绝' };
            top.append(
                make('strong', `${row.blockId} · ${row.author}`),
                make('span', statusLabels[row.status] || row.status, 'pill ' + (row.status === 'accepted' ? 'is-offline' : row.status === 'open' ? 'is-warn' : ''))
            );
            const diff = make('div', null, 'diff-box');
            diff.append(make('div', row.before, 'diff-del'), make('div', row.after, 'diff-add'));
            card.append(top, make('div', row.reason, 'muted'), diff);
            if (row.status === 'open') {
                const acts = make('div', null, 'diff-actions');
                acts.append(
                    button('拒绝', async () => {
                        await api.decideCorrection({ id: item.id, proposalId: row.id, action: 'reject' });
                        toast('已拒绝该校对提案', 'info');
                        await loadCorrectionsForContext(currentPaperContext);
                    }, 'btn-subtle'),
                    button('接受并生成新稿', async () => {
                        const updated = await api.decideCorrection({ id: item.id, proposalId: row.id, action: 'accept' });
                        if (own !== selected) return;
                        toast('已接受校对并生成新版阅读稿', 'ok');
                        await showPaper(updated, file, [], updated.readings[0]);
                    }, 'btn-primary')
                );
                card.append(acts);
            }
            body.append(card);
        }
    }
}

/* ==========================================================================
   Task Polling Helper
   ========================================================================== */
async function watchJob(kind, root, statusEl, finish) {
    const jobId = activeJobs[kind];
    while (root.isConnected && mode === kind && activeJobs[kind] === jobId) {
        const job = await api.getTask({ id: jobId });
        if (!root.isConnected || mode !== kind || activeJobs[kind] !== jobId) return;
        if (job.status === 'queued' || job.status === 'running') {
            statusEl.className = 'inline-status-banner';
            statusEl.textContent = job.status === 'queued' ? '任务排队中，等待 Agent 接单…' : 'Agent 正在深度分析中，请稍候…';
            await new Promise(resolve => setTimeout(resolve, 1200));
            continue;
        }
        if (job.status === 'completed') {
            await finish(job.result);
        } else if (job.status === 'expired' || job.status === 'timeout') {
            statusEl.className = 'inline-status-banner is-warn';
            statusEl.textContent = '任务超时 · ' + ({
                accepted: '中止请求已接受，未确认进程退出',
                failed: '中止请求失败，未确认退出',
                pending: '中止待确认'
            }[job.interruptStatus] || '中止状态未知');
        } else {
            statusEl.className = 'inline-status-banner is-error';
            statusEl.textContent = '任务失败：' + (job.error || job.status);
        }
        activeJobs[kind] = null;
        return;
    }
}

/* ==========================================================================
   Full-Stage View 1: AI Subscription Radar (Redesigned)
   ========================================================================== */
async function renderRadarStage() {
    const stage = el('radar-stage');
    const root = make('div', null, 'stage-container');
    stage.replaceChildren(root);

    const header = make('div', null, 'stage-header');
    const headLeft = make('div');
    headLeft.append(
        make('h1', 'AI 订阅雷达'),
        make('p', '管理 arXiv / OpenAlex 热点订阅，扫描仅拉取新候选；点击「AI 初筛」后才将所选摘要发送给 Agent 评审。')
    );
    const headActions = make('div', null, 'stage-header-actions');
    header.append(headLeft, headActions);
    root.append(header);

    const globalStatus = make('div', '', 'inline-status-banner');
    globalStatus.setAttribute('role', 'status');
    root.append(globalStatus);

    const grid = make('div', null, 'radar-grid');
    root.append(grid);

    // Left Panel: Subscription Manager
    const subPanel = make('section', null, 'panel-card');
    const subHead = make('div', null, 'panel-card-head');
    subHead.append(make('h2', '热点订阅规则'));
    const toggleFormBtn = make('button', '+ 新建订阅', 'btn-subtle');
    toggleFormBtn.type = 'button';
    subHead.append(toggleFormBtn);

    const subForm = make('div', null, 'sub-form');
    subForm.hidden = true;
    const fields = {};
    for (const [k, label, ph] of [
        ['name', '订阅名称', '例如：Agentic Reasoning'],
        ['term', '关键词', '例如：reasoning OR reflection'],
        ['category', 'arXiv 分类（可选）', '例如：cs.AI 或 cs.CL'],
        ['topic', 'OpenAlex 主题 ID（可选）', '例如：T10001']
    ]) {
        const stack = make('div', null, 'field-stack');
        const input = make('input');
        input.placeholder = ph;
        stack.append(make('label', label), input);
        subForm.append(stack);
        fields[k] = input;
    }

    const checkRow = make('div', null, 'check-row');
    const makeCheck = (label, checked) => {
        const wrap = make('label', null, 'check-pill');
        const box = make('input');
        box.type = 'checkbox';
        box.checked = checked;
        wrap.append(box, make('span', label));
        checkRow.append(wrap);
        return box;
    };
    const enabledBox = makeCheck('纳入扫描', true);
    const srcBoxes = { arxiv: makeCheck('arXiv', true), openalex: makeCheck('OpenAlex', true) };
    subForm.append(checkRow);

    let editingId = undefined;
    const formActions = make('div', null, 'dialog-actions');
    const cancelFormBtn = make('button', '取消', 'btn-subtle');
    cancelFormBtn.type = 'button';
    cancelFormBtn.addEventListener('click', () => {
        editingId = undefined;
        Object.values(fields).forEach(f => { f.value = ''; });
        subForm.hidden = true;
        saveSubBtn.textContent = '保存订阅';
    });
    const saveSubBtn = button('保存订阅', async () => {
        await api.saveSubscription({
            ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.value.trim()])),
            id: editingId,
            enabled: enabledBox.checked,
            sources: Object.keys(srcBoxes).filter(k => srcBoxes[k].checked)
        });
        toast(editingId ? '订阅规则已更新' : '新订阅规则已创建', 'ok');
        editingId = undefined;
        Object.values(fields).forEach(f => { f.value = ''; });
        subForm.hidden = true;
        saveSubBtn.textContent = '保存订阅';
        await refresh();
    }, 'btn-primary');
    formActions.append(cancelFormBtn, saveSubBtn);
    subForm.append(formActions);

    toggleFormBtn.addEventListener('click', () => {
        if (!subForm.hidden && !editingId) { subForm.hidden = true; return; }
        editingId = undefined;
        Object.values(fields).forEach(f => { f.value = ''; });
        enabledBox.checked = true;
        srcBoxes.arxiv.checked = srcBoxes.openalex.checked = true;
        saveSubBtn.textContent = '保存订阅';
        subForm.hidden = false;
        fields.name.focus();
    });

    const scanStatusBox = make('div', null, 'scan-status-box');
    const ruleList = make('div', null, 'rule-list');
    subPanel.append(subHead, subForm, scanStatusBox, ruleList);
    grid.append(subPanel);

    // Top Header Scan Actions
    const scanBtn = button('扫描启用的订阅', async () => {
        await api.scanRadar();
        toast('已启动订阅扫描', 'info');
        await refresh();
    }, 'btn-primary');
    const stopScanBtn = button('停止扫描', async () => {
        await api.stopRadar();
        toast('已请求停止扫描', 'warn');
        await refresh();
    }, 'btn-subtle');
    headActions.append(scanBtn, stopScanBtn);

    // Right Panel: AI Screening Desk & Candidate Feed
    const rightCol = make('div', null, 'screening-desk');
    const deskCard = make('section', null, 'panel-card');
    const deskHead = make('div', null, 'panel-card-head');
    deskHead.append(make('h2', 'AI 摘要初筛工作台'));
    const selectedBadge = make('span', '已选 0 / 20 篇', 'pill is-saved');
    deskHead.append(selectedBadge);

    const ctrlGrid = make('div', null, 'screening-controls-grid');
    const agentStack = make('div', null, 'field-stack');
    const agentSelect = make('select');
    agentSelect.append(option('选择执行 Agent…', ''));
    agentStack.append(make('label', '执行 Agent'), agentSelect);

    const criteriaStack = make('div', null, 'field-stack');
    const criteriaInput = make('textarea');
    criteriaInput.rows = 2;
    criteriaInput.maxLength = 1500;
    criteriaInput.placeholder = '输入本次初筛标准，例如：优先选择提出新架构、有开源代码或推理加速显著提升的论文…';
    const presetRow = make('div', null, 'preset-chips');
    for (const [label, text] of [
        ['架构与理论创新', '优先筛选提出新模型架构、新训练范式或重要理论突破的论文，忽略纯微调或增量改进。'],
        ['工程落地与开源', '关注推理加速、低显存部署、Agent 工具链及附带开源复现方案的高实用价值论文。'],
        ['高质量综述', '筛选系统性的前沿 Survey 或具有代表性的新 Benchmark 评测基准论文。']
    ]) {
        const chip = make('button', label, 'preset-chip');
        chip.type = 'button';
        chip.addEventListener('click', () => { criteriaInput.value = text; syncControls(); });
        presetRow.append(chip);
    }
    criteriaStack.append(make('label', '本次筛选要求'), criteriaInput, presetRow);
    ctrlGrid.append(agentStack, criteriaStack);

    const reviewStatus = make('div', '', 'inline-status-banner');
    const deskFoot = make('div', null, 'screening-bar-foot');
    const selectQuickGroup = make('div', null, 'paper-toolbar-group');
    const selectTop20Btn = make('button', '选前 20 篇未筛', 'btn-subtle');
    selectTop20Btn.type = 'button';
    const clearSelBtn = make('button', '清空所选', 'btn-ghost');
    clearSelBtn.type = 'button';
    selectQuickGroup.append(selectTop20Btn, clearSelBtn);

    const runGroup = make('div', null, 'paper-toolbar-group');
    let state = null, timer = null, seq = 0, busyReview = false;
    let feedFilter = 'all'; // 'all' | 'recommend' | 'unreviewed' | 'saved'
    let feedQuery = '', page = 0, rows = [], anchor = null, expanded = null;
    const limit = 100;
    function resetPage() { page = 0; anchor = expanded = null; }
    let completedSeen = null, initial = true;
    const chosen = new Set();

    const runReviewBtn = button('初筛所选', async () => {
        busyReview = true;
        syncControls();
        try {
            await api.startRadarReview({ ids: [...chosen], criteria: criteriaInput.value.trim(), agentId: agentSelect.value });
            toast('已派发 Agent 初筛任务', 'info');
            await refresh();
        } finally {
            busyReview = false;
            syncControls();
        }
    }, 'btn-primary');

    const stopReviewBtn = button('停止初筛', async () => {
        await api.stopRadarReview({ id: state.review.id });
        toast('已请求停止初筛', 'warn');
        await refresh();
    }, 'btn-subtle');

    runGroup.append(stopReviewBtn, runReviewBtn);
    deskFoot.append(selectQuickGroup, runGroup);
    deskCard.append(deskHead, ctrlGrid, reviewStatus, deskFoot);

    // Candidate Feed Toolbar & List
    const feedToolbar = make('div', null, 'feed-toolbar');
    const filterSeg = make('div', null, 'segmented');
    const filterBtns = {};
    for (const [key, label] of [['all', '全部候选'], ['recommend', 'AI 推荐'], ['unreviewed', '待初筛'], ['saved', '已入库']]) {
        const b = make('button', label);
        b.type = 'button';
        b.setAttribute('aria-pressed', String(feedFilter === key));
        b.addEventListener('click', () => {
            feedFilter = key; resetPage();
            Object.entries(filterBtns).forEach(([k, btn]) => btn.setAttribute('aria-pressed', String(k === key)));
            if (state) paintFeed(state);
            syncControls();
        });
        filterBtns[key] = b;
        filterSeg.append(b);
    }
    const feedSearch = make('input', null, 'feed-search');
    feedSearch.type = 'search';
    feedSearch.placeholder = '过滤候选标题或摘要…';
    feedSearch.addEventListener('input', () => {
        feedQuery = feedSearch.value.trim().toLowerCase(); resetPage();
        if (state) paintFeed(state);
    });
    feedToolbar.append(filterSeg, feedSearch);

    const feedList = make('div', null, 'candidate-list');
    const nav = make('div', null, 'radar-page-tools');
    const prev = make('button', '上一页', 'btn-ghost'), next = make('button', '下一页', 'btn-ghost');
    const pageLabel = make('span'), selectPage = make('button', '全选当页', 'btn-subtle');
    selectPage.title = 'Shift + 点击复选框可连续选择';
    nav.append(selectPage, prev, pageLabel, next);
    feedToolbar.insertBefore(nav, feedSearch);
    rightCol.append(feedToolbar, feedList); grid.append(deskCard, rightCol);
    function turn(delta) { page += delta; anchor = expanded = null; paintFeed(state); }
    prev.disabled = next.disabled = selectPage.disabled = true;
    prev.onclick = () => turn(-1); next.onclick = () => turn(1);
    selectPage.onclick = () => {
        const all = rows.every(c => chosen.has(c.id));
        if (!all && new Set([...chosen, ...rows.map(c => c.id)]).size > limit) return toast('跨页合计超过 100 篇，请先减少所选。', 'warn');
        for (const c of rows) { if (all) chosen.delete(c.id); else chosen.add(c.id); }
        anchor = null; paintFeed(state); syncControls();
    };
    stage.onclick = e => {
        const open = feedList.querySelector('details[open]');
        if (open && !open.contains(e.target)) { open.open = false; expanded = null; }
    };

    function syncControls() {
        const activeReview = ['queued', 'running'].includes(state?.review?.status);
        scanBtn.disabled = !state?.subscriptions.some(r => r.enabled) || Boolean(state?.scanning);
        stopScanBtn.disabled = !state?.scanning;
        stopReviewBtn.disabled = !activeReview;
        selectedBadge.textContent = `已选 ${chosen.size} / ${limit} 篇`;
        const agentName = agentSelect.selectedOptions[0]?.textContent || '';
        runReviewBtn.textContent = agentSelect.value ? `让 ${agentName} 初筛 (${chosen.size})` : `初筛所选 (${chosen.size})`;
        runReviewBtn.disabled = busyReview || activeReview || !agentSelect.value || !criteriaInput.value.trim() || !chosen.size || chosen.size > limit;
    }

    agentSelect.onchange = criteriaInput.oninput = syncControls;

    selectTop20Btn.addEventListener('click', () => {
        if (!state) return;
        chosen.clear();
        const unreviewed = state.candidates.filter(c => !c.dismissed && !c.review);
        const pool = unreviewed.length ? unreviewed : state.candidates.filter(c => !c.dismissed);
        for (const c of pool.slice(0, 20)) chosen.add(c.id);
        paintFeed(state);
        syncControls();
    });

    clearSelBtn.addEventListener('click', () => {
        chosen.clear();
        if (state) paintFeed(state);
        syncControls();
    });

    function paintFeed(s) {
        const active = s.candidates.filter(c => !c.dismissed);
        const picks = active.filter(c => c.review?.decision === 'recommend');
        const unrev = active.filter(c => !c.review);
        const saved = active.filter(c => Boolean(c.savedId));
        syncRadarBadge(picks.length);

        filterBtns.all.textContent = `全部 (${active.length})`;
        filterBtns.recommend.textContent = `AI 推荐 (${picks.length})`;
        filterBtns.unreviewed.textContent = `待初筛 (${unrev.length})`;
        filterBtns.saved.textContent = `已入库 (${saved.length})`;

        let visible = feedFilter === 'recommend' ? picks
            : feedFilter === 'unreviewed' ? unrev
                : feedFilter === 'saved' ? saved : active;
        if (feedQuery) {
            visible = visible.filter(c => `${c.record.title} ${c.record.abstract || ''}`.toLowerCase().includes(feedQuery));
        }

        for (const id of [...chosen]) if (!active.some(c => c.id === id)) chosen.delete(id);

        const pages = Math.max(1, Math.ceil(visible.length / limit));
        page = Math.max(0, Math.min(page, pages - 1));
        rows = visible.slice(page * limit, (page + 1) * limit);
        prev.disabled = page === 0; next.disabled = page + 1 >= pages;
        pageLabel.textContent = `${page + 1} / ${pages} 页`;
        selectPage.disabled = !rows.length;
        selectPage.textContent = rows.length && rows.every(c => chosen.has(c.id)) ? '取消当页全选' : '全选当页';
        feedList.replaceChildren();
        if (!visible.length) {
            feedList.append(make('div', feedFilter === 'recommend' ? '暂无 AI 推荐论文，可切换到「全部」选择候选发起初筛。' : '当前筛选下暂无候选论文。请先在左侧添加订阅并点击「扫描启用的订阅」。', 'catalog-empty'));
            return;
        }

        for (const c of rows) {
            const isRec = c.review?.decision === 'recommend';
            const card = make('article', null, 'candidate-card' + (chosen.has(c.id) ? ' is-selected' : '') + (isRec ? ' is-recommended' : ''));
            const top = make('div', null, 'candidate-top');

            const box = make('input', null, 'candidate-check');
            box.type = 'checkbox';
            box.checked = chosen.has(c.id);
            box.setAttribute('aria-label', `选择 ${c.record.title}`);
            box.addEventListener('click', e => {
                const a = rows.findIndex(row => row.id === anchor), b = rows.indexOf(c);
                const range = e.shiftKey && a >= 0 ? rows.slice(Math.min(a,b), Math.max(a,b)+1) : [c];
                if (box.checked && chosen.size + range.filter(row => !chosen.has(row.id)).length > limit) {
                    box.checked = chosen.has(c.id); return toast('单轮最多 100 篇，请先减少所选。', 'warn');
                }
                for (const row of range) { if (box.checked) chosen.add(row.id); else chosen.delete(row.id); }
                anchor = c.id;
                for (const [i, node] of [...feedList.children].entries()) {
                    const checked = chosen.has(rows[i].id);
                    node.querySelector('.candidate-check').checked = checked;
                    node.classList.toggle('is-selected', checked);
                }
                selectPage.textContent = rows.every(row => chosen.has(row.id)) ? '取消当页全选' : '全选当页';
                syncControls();
            });

            const main = make('div', null, 'candidate-main');
            main.append(make('h3', c.record.title, 'candidate-title'));

            const meta = make('div', null, 'candidate-meta');
            if (c.record.date) meta.append(make('span', c.record.date, 'pill'));
            if (c.record.source) meta.append(make('span', c.record.source, 'pill'));
            for (const m of c.matches) meta.append(make('span', `# ${m.name}`, 'pill is-saved'));
            if (c.record.authors?.length) meta.append(make('span', c.record.authors.slice(0, 3).join('、') + (c.record.authors.length > 3 ? ' 等' : '')));
            main.append(meta);

            const acts = make('div', null, 'candidate-actions');
            if (c.savedId) {
                acts.append(button('去馆藏阅读 →', async () => {
                    await setMode('library');
                    const found = localItemsCache.find(p => p.id === c.savedId);
                    if (found) {
                        activeRowKey = found.id;
                        showRows(localItemsCache, true);
                        await showPaper(found);
                    }
                }, 'btn-ai'));
            } else {
                acts.append(button('收藏入库', async () => {
                    await api.saveRadarCandidate({ id: c.id });
                    toast('已收藏至本地馆藏', 'ok');
                    await refresh();
                }, 'btn-subtle'));
            }
            acts.append(button('忽略', async () => {
                await api.dismissRadarCandidate({ id: c.id });
                await refresh();
            }, 'btn-ghost'));

            top.append(box, main);
            card.append(top);

            if (c.review) {
                const verdictMap = { recommend: '推荐必读', not_selected: '本轮未入选', skip: '略过', insufficient: '材料不足' };
                const reviewBox = make('div', null, 'candidate-review-box' + (isRec ? ' is-recommend' : ''));
                reviewBox.append(
                    make('strong', `${c.review.agentName} · ${verdictMap[c.review.decision] ?? c.review.decision}`),
                    c.review.reason ? make('span', `：${c.review.reason}`) : ''
                );
                card.append(reviewBox);
            }

            const abs = make('details', null, 'candidate-abstract');
            const text = c.record.abstract?.trim() || '';
            const preview = [...text].slice(0, 90).join('');
            if (preview.length < text.length) {
                const summary = make('summary');
                const base = make('span', '▸ ' + preview + '…', 'abstract-budget');
                base.setAttribute('aria-hidden', 'true');
                const excerpt = make('span', '▸ ' + text, 'abstract-excerpt');
                summary.append(base, excerpt, make('span', '收起摘要', 'abstract-close'));
                abs.open = expanded === c.id;
                summary.onclick = e => {
                    e.preventDefault();
                    for (const other of feedList.querySelectorAll('details[open]')) if (other !== abs) other.open = false;
                    abs.open = !abs.open; expanded = abs.open ? c.id : null;
                };
                
                abs.append(summary, make('p', text)); card.append(abs);
            } else card.append(make('div', text || '来源未提供摘要。', 'candidate-meta'));
            card.append(acts);
            feedList.append(card);
        }
    }

    async function refresh() {
        const n = ++seq;
        const s = await api.radarState();
        if (n !== seq || !root.isConnected || mode !== 'radar') return;
        state = s;
        clearTimeout(timer);

        // Scan status card
        scanStatusBox.replaceChildren();
        const statusLine = make('div', null, 'rule-title');
        statusLine.append(
            make('span', null, 'status-dot ' + (s.scanning ? 'is-pulse' : s.latestScan?.status === 'completed' ? 'is-on' : '')),
            make('span', s.scanning ? '正在扫描订阅源…'
                : s.latestScan?.error ? `扫描异常：${s.latestScan.error}`
                    : s.latestScan?.status === 'completed' ? `最近扫描新增 ${s.latestScan.newCount ?? 0} 篇候选`
                        : s.latestScan?.status === 'cancelled' ? '扫描已手动停止' : '等待手动扫描')
        );
        scanStatusBox.append(statusLine);
        const srcEntries = Object.entries(s.sources || {});
        if (srcEntries.length) {
            const det = make('details', null, 'scan-sources-details');
            det.append(make('summary', `查看 ${srcEntries.length} 个源同步状态`));
            const ul = make('ul', null, 'scan-sources-list');
            for (const [k, v] of srcEntries) ul.append(make('li', `${k}：${v}`));
            det.append(ul);
            scanStatusBox.append(det);
        }

        // Rule list
        ruleList.replaceChildren();
        if (!s.subscriptions.length) {
            ruleList.append(make('p', '暂无订阅规则，点击右上角「+ 新建订阅」开始追踪前沿论文。', 'muted'));
        }
        for (const r of s.subscriptions) {
            const card = make('article', null, 'rule-card');
            const top = make('div', null, 'rule-card-top');
            const title = make('div', null, 'rule-title');
            title.append(make('span', null, 'status-dot' + (r.enabled ? ' is-on' : '')), make('span', r.name));
            top.append(title, make('span', r.enabled ? '启用' : '停用', 'pill' + (r.enabled ? ' is-offline' : '')));

            const meta = make('div', null, 'rule-meta');
            if (r.term) meta.append(make('span', `词: ${r.term}`, 'pill'));
            if (r.category) meta.append(make('span', `cat:${r.category}`, 'pill'));
            if (r.topic) meta.append(make('span', `topic:${r.topic}`, 'pill'));
            for (const src of r.sources || []) meta.append(make('span', src, 'pill'));

            const acts = make('div', null, 'rule-actions');
            acts.append(button('编辑', () => {
                editingId = r.id;
                saveSubBtn.textContent = '保存修改';
                for (const k of Object.keys(fields)) fields[k].value = r[k] || '';
                enabledBox.checked = r.enabled;
                for (const k of Object.keys(srcBoxes)) srcBoxes[k].checked = (r.sources || []).includes(k);
                subForm.hidden = false;
                fields.name.focus();
            }, 'btn-subtle'));

            if (r.instructions) {
                acts.append(button('沿用旧要求', () => {
                    criteriaInput.value = r.instructions;
                    syncControls();
                    toast('已填入该订阅的筛选要求', 'info');
                }, 'btn-ghost'));
            }

            let armed = false;
            const delBtn = make('button', '删除', 'btn-danger-ghost');
            delBtn.type = 'button';
            delBtn.addEventListener('click', async () => {
                if (!armed) {
                    armed = true;
                    delBtn.textContent = '确认删除？';
                    setTimeout(() => { armed = false; if (delBtn.isConnected) delBtn.textContent = '删除'; }, 3000);
                    return;
                }
                delBtn.disabled = true;
                try {
                    await api.removeSubscription({ id: r.id });
                    toast(`已删除订阅：${r.name}`, 'info');
                    await refresh();
                } catch (error) { toast(msg(error), 'error'); }
            });
            acts.append(delBtn);

            card.append(top, meta, acts);
            ruleList.append(card);
        }

        // Review status banner
        if (s.review?.error) {
            reviewStatus.className = 'inline-status-banner is-error';
            reviewStatus.textContent = s.review.error;
        } else if (s.review?.status) {
            const stMap = {
                completed: ['is-ok', '最近一轮 AI 初筛已完成'],
                cancelled: ['is-warn', '初筛任务已中止'],
                timeout: ['is-warn', '初筛任务已超时'],
                running: ['', 'Agent 正在阅读摘要并筛选推荐论文…'],
                queued: ['', '初筛任务排队中…']
            };
            const [cls, txt] = stMap[s.review.status] || ['', ''];
            reviewStatus.className = `inline-status-banner ${cls}`;
            reviewStatus.textContent = txt;
        } else {
            reviewStatus.textContent = '';
        }

        const completedId = s.review?.status === 'completed' ? s.review.id : null;
        if ((completedId && completedId !== completedSeen) || (initial && s.candidates.some(c => !c.dismissed && c.review?.decision === 'recommend'))) {
            feedFilter = 'recommend'; resetPage();
            Object.entries(filterBtns).forEach(([k, btn]) => btn.setAttribute('aria-pressed', String(k === 'recommend')));
            chosen.clear();
        }
        if (completedId) completedSeen = completedId;
        initial = false;

        paintFeed(s);
        syncControls();
        if (s.scanning || ['queued', 'running'].includes(s.review?.status)) {
            timer = setTimeout(() => {
                if (root.isConnected && mode === 'radar') refresh().catch(e => { globalStatus.textContent = msg(e); });
            }, 1200);
        }
    }

    syncControls();
    try {
        const [, settings] = await Promise.all([refresh(), api.taskSettings()]);
        if (!root.isConnected || mode !== 'radar') return;
        agentSelect.append(...settings.agents.map(a => option(a.name, a.id)));
        agentSelect.value = settings.radarAgentId || '';
        syncControls();
    } catch (e) {
        globalStatus.className = 'inline-status-banner is-error';
        globalStatus.textContent = msg(e);
    }
}

/* ==========================================================================
   Full-Stage View 2: Multi-Paper Synthesis Matrix (2D Pivot Table + Basket)
   ========================================================================== */
function cellsToMarkdown(cells, titles, paperIds, dimensions) {
    const byKey = new Map(cells.map(c => [`${c.paperId}||${c.dimension}`, c]));
    const esc = s => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
    const header = `| 比较维度 | ${paperIds.map(id => esc(titles.get(id) || id)).join(' | ')} |`;
    const sep = `| --- | ${paperIds.map(() => '---').join(' | ')} |`;
    const rows = dimensions.map(dim => {
        const cols = paperIds.map(id => {
            const cell = byKey.get(`${id}||${dim}`);
            if (!cell) return '—';
            return cell.evidence ? `${esc(cell.conclusion)}（依据：${esc(cell.evidence)}）` : esc(cell.conclusion);
        });
        return `| ${esc(dim)} | ${cols.join(' | ')} |`;
    });
    return [header, sep, ...rows].join('\n');
}

async function renderMatrixStage() {
    const stage = el('matrix-stage');
    const root = make('div', null, 'stage-container');
    stage.replaceChildren(root);

    const header = make('div', null, 'stage-header');
    const headLeft = make('div');
    headLeft.append(
        make('h1', '论文横向对比矩阵'),
        make('p', '选择 2–6 篇本地馆藏论文与最多 8 个比较维度，由对比 Agent 自动提取结论与页码/块号依据，生成二维对比表。')
    );
    const headActions = make('div', null, 'stage-header-actions');
    const toggleConfigBtn = make('button', matrixState.configCollapsed ? '展开配置面板' : '收起配置面板', 'btn-subtle');
    toggleConfigBtn.type = 'button';
    headActions.append(toggleConfigBtn, button('配置对比 Agent', () => el('settings').click(), 'btn-subtle'));
    header.append(headLeft, headActions);
    root.append(header);

    const statusEl = make('div', '', 'inline-status-banner');
    statusEl.setAttribute('role', 'status');
    root.append(statusEl);

    const configGrid = make('div', null, 'matrix-config-grid');
    configGrid.hidden = matrixState.configCollapsed;
    toggleConfigBtn.addEventListener('click', () => {
        matrixState.configCollapsed = !matrixState.configCollapsed;
        configGrid.hidden = matrixState.configCollapsed;
        toggleConfigBtn.textContent = matrixState.configCollapsed ? '展开配置面板' : '收起配置面板';
    });

    const resultSection = make('section', null, 'panel-card');
    resultSection.hidden = !matrixState.lastResult;

    root.append(configGrid, resultSection);

    try {
        const [{ items }, taskCfg] = await Promise.all([api.list({ folder: 'all', query: '' }), api.taskSettings()]);
        if (!root.isConnected || mode !== 'matrix') return;

        localItemsCache = items;
        const titles = new Map(items.map(p => [p.id, p.record.title]));
        const hasFulltext = new Map(items.map(p => [p.id, p.artifacts.some(a => ['html', 'pdf', 'tei'].includes(a.kind))]));

        // Left Config Card: Interactive Paper Picker
        const paperCard = make('section', null, 'panel-card');
        const paperHead = make('div', null, 'panel-card-head');
        const pickCount = make('span', `已选 ${compareBasket.size} / 6 篇`, 'pill is-saved');
        paperHead.append(make('h2', '1. 选择对比论文（2–6 篇）'), pickCount);

        const pickerTools = make('div', null, 'dim-input-row');
        const pickerSearch = make('input');
        pickerSearch.type = 'search';
        pickerSearch.placeholder = '按标题筛选本地馆藏…';
        const clearBasketBtn = make('button', '清空', 'btn-subtle');
        clearBasketBtn.type = 'button';
        pickerTools.append(pickerSearch, clearBasketBtn);

        const pickerList = make('div', null, 'picker-list');
        function renderPicker() {
            const q = pickerSearch.value.trim().toLowerCase();
            pickerList.replaceChildren();
            pickCount.textContent = `已选 ${compareBasket.size} / 6 篇`;
            const list = items.filter(p => !q || p.record.title.toLowerCase().includes(q));
            if (!list.length) {
                pickerList.append(make('p', items.length ? '无匹配馆藏论文' : '本地馆藏为空，请先在「在线检索」收藏或导入 PDF。', 'muted'));
                return;
            }
            for (const p of list) {
                const checked = compareBasket.has(p.id);
                const row = make('label', null, 'picker-item' + (checked ? ' is-checked' : ''));
                const box = make('input');
                box.type = 'checkbox';
                box.checked = checked;
                box.addEventListener('change', () => {
                    if (box.checked) {
                        if (compareBasket.size >= 6) {
                            box.checked = false;
                            toast('最多选择 6 篇论文进行横向对比', 'warn');
                            return;
                        }
                        compareBasket.add(p.id);
                    } else {
                        compareBasket.delete(p.id);
                    }
                    syncMatrixBadge();
                    row.classList.toggle('is-checked', box.checked);
                    pickCount.textContent = `已选 ${compareBasket.size} / 6 篇`;
                });
                const info = make('div', null, 'picker-item-body');
                info.append(make('div', p.record.title, 'picker-item-title'));
                const meta = make('div', null, 'paper-card-pills');
                if (p.record.date) meta.append(make('span', p.record.date.slice(0, 7), 'pill'));
                meta.append(make('span', hasFulltext.get(p.id) ? '有全文' : '仅摘要', 'pill ' + (hasFulltext.get(p.id) ? 'is-offline' : 'is-warn')));
                info.append(meta);
                row.append(box, info);
                pickerList.append(row);
            }
        }
        pickerSearch.addEventListener('input', renderPicker);
        clearBasketBtn.addEventListener('click', () => {
            compareBasket.clear();
            syncMatrixBadge();
            renderPicker();
        });
        renderPicker();
        paperCard.append(paperHead, pickerTools, pickerList);

        // Right Config Card: Dimensions + Evidence Scope + Run
        const dimCard = make('section', null, 'panel-card');
        const dimHead = make('div', null, 'panel-card-head');
        const dimCount = make('span', `${matrixState.dimensions.length} / 8`, 'pill');
        dimHead.append(make('h2', '2. 设定比较维度与范围'), dimCount);

        const dimTags = make('div', null, 'dim-tags');
        function renderDims() {
            dimTags.replaceChildren();
            dimCount.textContent = `${matrixState.dimensions.length} / 8`;
            if (!matrixState.dimensions.length) {
                dimTags.append(make('span', '请添加至少 1 个比较维度…', 'muted'));
                return;
            }
            for (const d of matrixState.dimensions) {
                const tag = make('span', null, 'dim-tag');
                const rm = make('button', '×');
                rm.type = 'button';
                rm.setAttribute('aria-label', `删除维度 ${d}`);
                rm.addEventListener('click', () => {
                    matrixState.dimensions = matrixState.dimensions.filter(x => x !== d);
                    renderDims();
                });
                tag.append(make('span', d), rm);
                dimTags.append(tag);
            }
        }

        const dimInputRow = make('div', null, 'dim-input-row');
        const dimInput = make('input');
        dimInput.maxLength = 100;
        dimInput.placeholder = '输入新维度后回车，例如：推理复杂度';
        const addDim = () => {
            const val = dimInput.value.trim();
            if (!val) return;
            if (matrixState.dimensions.includes(val)) { toast('该维度已存在', 'warn'); return; }
            if (matrixState.dimensions.length >= 8) { toast('最多支持 8 个比较维度', 'warn'); return; }
            matrixState.dimensions.push(val);
            dimInput.value = '';
            renderDims();
        };
        dimInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addDim(); } });
        const addDimBtn = make('button', '添加', 'btn-subtle');
        addDimBtn.type = 'button';
        addDimBtn.addEventListener('click', addDim);
        dimInputRow.append(dimInput, addDimBtn);

        const presets = make('div', null, 'preset-chips');
        for (const [label, dims] of [
            ['方法对比模板', ['核心方法', '模型架构', '数据集与基准', '主要实验结果', '局限性']],
            ['工程落地模板', ['开源与复现', '算力与显存需求', '推理延迟', '适用场景']],
            ['理论分析模板', ['核心假设', '理论保证', '与经典基线差异', '开放问题']]
        ]) {
            const b = make('button', label, 'preset-chip');
            b.type = 'button';
            b.addEventListener('click', () => { matrixState.dimensions = [...dims]; renderDims(); });
            presets.append(b);
        }
        renderDims();

        // Evidence Basis Segmented Toggle
        const basisWrap = make('div', null, 'field-stack');
        const basisSeg = make('div', null, 'segmented');
        for (const [val, label] of [['abstract', '仅依据摘要（快速）'], ['full', '读取本地全文（含页码/块号依据）']]) {
            const b = make('button', label);
            b.type = 'button';
            b.setAttribute('aria-pressed', String(matrixState.basis === val));
            b.addEventListener('click', () => {
                matrixState.basis = val;
                basisSeg.querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
            });
            basisSeg.append(b);
        }
        basisWrap.append(make('label', '证据读取范围'), basisSeg);

        const agentInfo = taskCfg.agents.find(a => a.id === taskCfg.compareAgentId);
        const agentNote = make('p', agentInfo ? `当前对比 Agent：${agentInfo.name}` : '尚未配置对比 Agent，请点击右上角「配置对比 Agent」。', 'field-hint');

        function renderResultTable(result, titleMap) {
            resultSection.hidden = false;
            resultSection.replaceChildren();
            const cells = result?.cells || [];
            const paperIds = [...new Set(cells.map(c => c.paperId))];
            const dims = [...new Set(cells.map(c => c.dimension))];

            const rHead = make('div', null, 'matrix-result-head');
            const titleBox = make('div');
            titleBox.append(make('h2', `对比结果（${paperIds.length} 篇 × ${dims.length} 维度）`));

            const rTools = make('div', null, 'paper-toolbar-group');
            const viewSeg = make('div', null, 'segmented');
            for (const [v, l] of [['pivot', '二维矩阵'], ['list', '明细列表']]) {
                const b = make('button', l);
                b.type = 'button';
                b.setAttribute('aria-pressed', String(matrixState.viewMode === v));
                b.addEventListener('click', () => {
                    matrixState.viewMode = v;
                    renderResultTable(result, titleMap);
                });
                viewSeg.append(b);
            }
            const copyMdBtn = button('复制 Markdown 表格', async () => {
                await navigator.clipboard.writeText(cellsToMarkdown(cells, titleMap, paperIds, dims));
                toast('已复制二维对比 Markdown 表格', 'ok');
            }, 'btn-ai');
            rTools.append(viewSeg, copyMdBtn);
            rHead.append(titleBox, rTools);

            const wrap = make('div', null, 'matrix-wrap');
            const table = make('table', null, 'matrix-table');

            if (matrixState.viewMode === 'pivot') {
                const byKey = new Map(cells.map(c => [`${c.paperId}||${c.dimension}`, c]));
                const thead = make('thead');
                const htr = make('tr');
                htr.append(make('th', '比较维度', 'sticky-col'));
                for (const id of paperIds) htr.append(make('th', titleMap.get(id) || id));
                thead.append(htr);

                const tbody = make('tbody');
                for (const dim of dims) {
                    const tr = make('tr');
                    tr.append(make('th', dim, 'sticky-col'));
                    for (const id of paperIds) {
                        const td = make('td');
                        const cell = byKey.get(`${id}||${dim}`);
                        if (!cell) {
                            td.append(make('div', '—', 'matrix-cell-conclusion is-missing'));
                        } else {
                            const isMissing = cell.conclusion === '未报告';
                            td.append(make('div', String(cell.conclusion ?? ''), 'matrix-cell-conclusion' + (isMissing ? ' is-missing' : '')));
                            if (cell.evidence) {
                                const det = make('details', null, 'matrix-cell-evidence');
                                det.append(make('summary', '查看依据'), make('p', String(cell.evidence)));
                                td.append(det);
                            }
                        }
                        tr.append(td);
                    }
                    tbody.append(tr);
                }
                table.append(thead, tbody);
            } else {
                const thead = make('thead');
                const htr = make('tr');
                for (const l of ['论文', '维度', '结论', '依据']) htr.append(make('th', l));
                thead.append(htr);
                const tbody = make('tbody');
                for (const cell of cells) {
                    const tr = make('tr');
                    for (const v of [titleMap.get(cell.paperId) || cell.paperId, cell.dimension, cell.conclusion, cell.evidence]) {
                        tr.append(make('td', typeof v === 'string' ? v : JSON.stringify(v) ?? ''));
                    }
                    tbody.append(tr);
                }
                table.append(thead, tbody);
            }

            wrap.append(table);
            resultSection.append(rHead, wrap);
        }

        const finish = result => {
            matrixState.lastResult = result;
            matrixState.lastTitles = new Map(titles);
            matrixState.configCollapsed = true;
            configGrid.hidden = true;
            toggleConfigBtn.textContent = '展开配置面板';
            statusEl.className = 'inline-status-banner';
            statusEl.textContent = `对比完成 · 共抽取 ${result.cells.length} 个单元格`;
            toast('论文横向对比矩阵已生成', 'ok');
            renderResultTable(result, titles);
        };

        const runBtn = button('开始 AI 横向对比', async () => {
            if (!activeJobs.matrix) {
                const ids = [...compareBasket].filter(id => titles.has(id));
                if (ids.length < 2 || ids.length > 6 || !matrixState.dimensions.length || matrixState.dimensions.length > 8) {
                    throw new Error('请选择 2–6 篇馆藏论文，并设定 1–8 个比较维度');
                }
                if (matrixState.basis === 'full') {
                    const missing = ids.filter(id => !hasFulltext.get(id)).map(id => titles.get(id));
                    if (missing.length) throw new Error(`以下论文尚无本地全文，请先下载或切回「仅依据摘要」：${missing[0]}`);
                }
                activeJobs.matrix = (await api.startComparison({
                    paperIds: ids,
                    dimensions: [...matrixState.dimensions],
                    mode: matrixState.basis
                })).id;
            }
            await watchJob('matrix', root, statusEl, finish);
        }, 'btn-primary');

        dimCard.append(dimHead, dimTags, dimInputRow, presets, basisWrap, agentNote, runBtn);
        configGrid.append(paperCard, dimCard);

        if (matrixState.lastResult) renderResultTable(matrixState.lastResult, matrixState.lastTitles);
        if (activeJobs.matrix) await watchJob('matrix', root, statusEl, finish);
    } catch (e) {
        statusEl.className = 'inline-status-banner is-error';
        statusEl.textContent = msg(e);
    }
}

/* ==========================================================================
   Mode Switching & Keyboard-Navigable Command Palette (⌘K)
   ========================================================================== */
async function setMode(value) {
    mode = value;
    requestNumber++;

    el('discover').setAttribute('aria-pressed', String(value === 'discover'));
    el('library').setAttribute('aria-pressed', String(value === 'library'));
    el('nav-radar').setAttribute('aria-pressed', String(value === 'radar'));
    el('nav-matrix').setAttribute('aria-pressed', String(value === 'matrix'));
    syncLayout();

    if (value === 'radar') { void renderRadarStage(); return; }
    if (value === 'matrix') { void renderMatrixStage(); return; }

    resetDetail();
    query = '';
    el('query').value = '';
    el('local').hidden = value !== 'library';
    el('discover-filters').hidden = value !== 'discover';
    el('more').hidden = true;
    el('results').replaceChildren();

    if (value === 'library') await refreshLocal();
    else notice('联合检索 OpenAlex 与 arXiv');
}

function openCommandPalette() {
    const dialog = el('cmd-dialog');
    const input = el('cmd-input');
    const list = el('cmd-list');
    let flatItems = [];
    let activeIdx = 0;

    const baseCommands = [
        { group: '工作区', label: '在线检索 (OpenAlex + arXiv)', hint: 'Discover', run: () => setMode('discover') },
        { group: '工作区', label: '本地馆藏库', hint: 'Library', run: () => setMode('library') },
        { group: '工作区', label: 'AI 订阅雷达', hint: 'Radar', run: () => setMode('radar') },
        { group: '工作区', label: `论文横向对比矩阵${compareBasket.size ? `（篮内 ${compareBasket.size} 篇）` : ''}`, hint: 'Matrix', run: () => setMode('matrix') },
        { group: '阅读与界面', label: '切换左侧目录', hint: 'Catalog', run: () => el('catalog-toggle').click() },
        { group: '阅读与界面', label: '切换右侧伴读工作台', hint: 'Studio', run: () => el('studio-toggle').click() },
        { group: '阅读与界面', label: '显示 / 隐藏段落级 AI 批注', hint: 'Annotations', run: () => el('annotations-toggle').click() },
        { group: '阅读与界面', label: '学术与 Agent 编队设置', hint: 'Settings', run: () => el('settings').click() }
    ];

    if (currentPaperContext?.scope || currentPaperContext?.editionScope) {
        const loc = currentPaperContext.editionScope || currentPaperContext.scope;
        baseCommands.unshift(
            { group: '当前论文 AI', label: '复制「精读审阅指令」给 Agent', hint: 'AI Prompt', run: () => copyPrompt('review', currentPaperContext.paperTitle, loc) },
            { group: '当前论文 AI', label: '复制「逐段批注指令」给 Agent', hint: 'AI Prompt', run: () => copyPrompt('annotate', currentPaperContext.paperTitle, loc) }
        );
    }

    const paperCommands = localItemsCache.slice(0, 40).map(p => ({
        group: '快速打开本地馆藏',
        label: p.record.title,
        hint: p.record.date?.slice(0, 7) || '馆藏',
        run: async () => {
            if (mode !== 'library') await setMode('library');
            activeRowKey = p.id;
            showRows(localItemsCache, true);
            await showPaper(p);
        }
    }));

    function updateHighlight() {
        list.querySelectorAll('.cmd-item').forEach((node, idx) => {
            node.classList.toggle('is-active', idx === activeIdx);
            if (idx === activeIdx) node.scrollIntoView({ block: 'nearest' });
        });
    }

    function renderList(filter = '') {
        list.replaceChildren();
        const q = filter.trim().toLowerCase();
        const all = [...baseCommands, ...paperCommands].filter(c => !q || c.label.toLowerCase().includes(q) || c.hint.toLowerCase().includes(q));
        flatItems = all.slice(0, 24);
        activeIdx = 0;

        if (!flatItems.length) {
            list.append(make('div', '未找到匹配的指令或本地论文', 'catalog-empty'));
            return;
        }
        let lastGroup = '';
        flatItems.forEach((cmd, idx) => {
            if (cmd.group !== lastGroup) {
                lastGroup = cmd.group;
                list.append(make('div', cmd.group, 'cmd-group-label'));
            }
            const btn = make('button', null, 'cmd-item' + (idx === 0 ? ' is-active' : ''));
            btn.type = 'button';
            btn.setAttribute('role', 'option');
            btn.append(make('strong', cmd.label), make('span', cmd.hint));
            btn.addEventListener('click', () => { dialog.close(); void cmd.run(); });
            list.append(btn);
        });
    }

    input.value = '';
    input.oninput = () => renderList(input.value);
    input.onkeydown = event => {
        if (event.key === 'ArrowDown') {
            event.preventDefault();
            if (flatItems.length) { activeIdx = (activeIdx + 1) % flatItems.length; updateHighlight(); }
        } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            if (flatItems.length) { activeIdx = (activeIdx - 1 + flatItems.length) % flatItems.length; updateHighlight(); }
        } else if (event.key === 'Enter' && flatItems[activeIdx]) {
            event.preventDefault();
            dialog.close();
            void flatItems[activeIdx].run();
        }
    };

    renderList();
    dialog.showModal();
    input.focus();
}

/* ==========================================================================
   Settings & Agent Fleet Dialog Wiring
   ========================================================================== */
async function loadTaskSettings(payload) {
    const form = el('task-settings');
    const controls = [...form.querySelectorAll('select,button')];
    const status = el('task-settings-status');
    controls.forEach(c => { c.disabled = true; });
    try {
        const data = payload ? await api.setTaskSettings(payload) : await api.taskSettings();
        for (const [id, sel] of [['radar-agent', data.radarAgentId], ['compare-agent', data.compareAgentId]]) {
            const select = el(id);
            select.replaceChildren(option('不启用', ''), ...data.agents.map(a => option(a.name, a.id)));
            select.value = sel ?? '';
        }
        controls.forEach(c => { c.disabled = false; });
        status.textContent = payload ? 'Agent 编队设置已保存' : '';
        if (payload) toast('Agent 编队设置已保存', 'ok');
    } catch (e) {
        status.textContent = msg(e);
    }
}

el('task-settings').addEventListener('submit', e => {
    e.preventDefault();
    void loadTaskSettings({
        radarAgentId: el('radar-agent').value || null,
        compareAgentId: el('compare-agent').value || null
    });
});

/* ==========================================================================
   Global Event Wiring
   ========================================================================== */
const on = (id, event, fn) => el(id).addEventListener(event, async evt => {
    try { await fn(evt); }
    catch (error) { toast(msg(error), 'error'); }
});

on('select-all-papers','click',() => {
    if (!multiIndex || buildingIndex) return;
    const checked = deleteSelection.size !== visiblePicks.size;
    deleteSelection.clear(); indexSelection.clear();
    for (const [id, {pick, canIndex}] of visiblePicks) {
        pick.checked = checked;
        if (checked) { deleteSelection.add(id); if (canIndex) indexSelection.add(id); }
    }
    syncIndexTools();
});
on('withdraw-selected','click',()=>withdrawPapers([...deleteSelection]));
on('index-multi','click',() => { multiIndex = !multiIndex; showRows(displayedLibrary.items,true,false,displayedLibrary.ranked); });
const autoTags = el('auto-index-tags');
autoTags.checked = localStorage.getItem('scholar.autoIndexTags') === 'true';
autoTags.addEventListener('change',()=>localStorage.setItem('scholar.autoIndexTags',String(autoTags.checked)));
on('build-index','click',async () => {
    if (buildingIndex || !indexSelection.size) return;
    const ids = new Set(indexSelection);
    buildingIndex = true; syncIndexTools();
    try {
        const {items} = await api.list({folder:'all'});
        await reviewIndex(el('index-review'), items.filter(r=>ids.has(r.id) && !r.indexNotePath && !r.indexPending), api, autoTags.checked);
    } finally { buildingIndex = false; syncIndexTools(); if (mode === 'library') await refreshLocal(); }
});
on('scholar-search-submit','contextmenu',async event => {
    event.preventDefault();
    const term = el('query').value.trim(); if (!term) { notice('输入要语义检索的问题或主题'); return; }
    const own = ++requestNumber;
    notice('正在馆藏索引中语义检索…'); el('more').hidden = true;
    try {
        const [{ids,emptyLibrary},{items}] = await Promise.all([api.semanticSearch(term),api.list({folder:'all'})]);
        if (own !== requestNumber) return;
        const byId = new Map(items.map(row=>[row.id,row]));
        const matches = ids.map(id=>byId.get(id)).filter(Boolean);
        showRows(matches,true,false,true);
        notice(emptyLibrary ? '请先在本地管理中勾选论文，点击「构建索引」' : `馆藏语义检索 · ${mode === 'library' ? filterLocalTags(matches).length : matches.length} 篇`);
    } catch (error) { if (own === requestNumber) notice(`语义检索失败：${msg(error)}`); }
});
on('search', 'submit', event => {
    event.preventDefault();
    query = el('query').value.trim();
    return mode === 'discover' ? search() : refreshLocal();
});

on('catalog-toggle', 'click', () => {
    catalogOpen = !catalogOpen;
    syncLayout();
});

on('studio-toggle', 'click', () => {
    studioOpen = !studioOpen;
    syncLayout();
});

on('annotations-toggle', 'click', () => {
    const hidden = document.body.classList.toggle('hide-annotations');
    el('annotations-toggle').setAttribute('aria-pressed', String(!hidden));
});

on('discover', 'click', () => setMode('discover'));
on('library', 'click', () => setMode('library'));
on('nav-radar', 'click', () => setMode('radar'));
on('nav-matrix', 'click', () => setMode('matrix'));
on('more', 'click', () => search(true));
on('folders', 'change', refreshLocal);
function applyLibraryTagFilter() {
    if (mode !== 'library') return;
    if (displayedLibrary.ranked) {
        const { items } = displayedLibrary;
        showRows(items, true, false, true);
        notice(`馆藏语义检索 · ${filterLocalTags(items).length} / ${items.length} 篇`);
    } else {
        notice(`显示 ${getFilteredLocalItems(localItemsCache).length} / ${localItemsCache.length} 篇本地馆藏`);
        showRows(localItemsCache, true);
    }
}
const tagList = el('library-tags-list');
new ResizeObserver(syncTagFacetFold).observe(tagList);
on('library-tags-list', 'click', event => {
    const chip = event.target.closest('.library-tag-chip');
    if (!chip) return;
    const { key, label } = chip.dataset;
    if (selectedLocalTags.has(key)) {
        selectedLocalTags.delete(key);
        if (!tagFacetRows.some(facet => facet.key === key)) syncTagFacets();
        else syncTagFacetSelection();
    } else {
        selectedLocalTags.set(key, label);
        syncTagFacetSelection();
    }
    applyLibraryTagFilter();
});
on('library-tags-clear', 'click', () => {
    selectedLocalTags.clear();
    syncTagFacets();
    applyLibraryTagFilter();
    tagList.querySelector('button')?.focus({preventScroll:true});
});
on('library-tags-toggle', 'click', () => {
    tagFacetsExpanded = !tagFacetsExpanded;
    tagList.classList.toggle('is-expanded', tagFacetsExpanded);
    if (!tagFacetsExpanded) tagList.scrollTop = 0;
    syncTagFacetFold();
});
api.onLocalTagsChanged?.(async changes => {
    const byId = new Map(changes.map(row=>[row.id, row.localTags]));
    const editor = activeTagEditor;
    if (editor?.row.isConnected && byId.has(editor.id)) editor.draw(byId.get(editor.id));
    for (const row of [...localItemsCache, ...displayedLibrary.items]) if (byId.has(row.id)) row.localTags = byId.get(row.id);
    if (mode !== 'library') return;
    try {
        if (!displayedLibrary.ranked) { await refreshLocal(); return; }
        const ranked = displayedLibrary, own = requestNumber;
        const { tagFacets } = await api.list({folder:'all'});
        if (mode !== 'library' || own !== requestNumber || displayedLibrary !== ranked) return;
        syncTagFacets(tagFacets);
        const { items } = ranked;
        showRows(items, true, false, true);
        notice(`馆藏语义检索 · ${filterLocalTags(items).length} / ${items.length} 篇`);
    } catch (error) { toast(msg(error), 'error'); }
});

on('library-sort', 'change', () => {
    librarySort = el('library-sort').value;
    if (mode === 'library') showRows(localItemsCache, true);
});

document.querySelectorAll('.source-chip[data-source-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
        sourceFilter = btn.dataset.sourceFilter;
        document.querySelectorAll('.source-chip[data-source-filter]').forEach(b => {
            const active = b === btn;
            b.classList.toggle('active', active);
            b.setAttribute('aria-pressed', String(active));
        });
        if (mode === 'discover' && discoverItemsCache.length) showRows(discoverItemsCache, false);
    });
});

document.querySelectorAll('.smart-pill[data-smart]').forEach(btn => {
    btn.addEventListener('click', () => {
        smartFilter = btn.dataset.smart;
        document.querySelectorAll('.smart-pill[data-smart]').forEach(b => {
            const active = b === btn;
            b.classList.toggle('active', active);
            b.setAttribute('aria-selected', String(active));
        });
        if (mode === 'library') {
            const shownCount = getFilteredLocalItems(localItemsCache).length;
            notice(`显示 ${shownCount} / ${localItemsCache.length} 篇本地馆藏`);
            showRows(localItemsCache, true);
        }
    });
});

document.querySelectorAll('.studio-tab').forEach(btn => {
    btn.addEventListener('click', () => {
        studioTab = btn.dataset.studioTab;
        renderStudio();
    });
});

on('import-pdf', 'click', async event => {
    const trigger = event.currentTarget;
    const own = selected;
    trigger.disabled = true;
    try {
        const result = await api.importPdf();
        if (!result || mode !== 'library') return;
        const { items, failures } = result;
        if (items.length && own === selected) {
            query = '';
            el('query').value = '';
            el('folders').value = 'all';
            smartFilter = 'all';
            document.querySelectorAll('.smart-pill[data-smart]').forEach(b => b.classList.toggle('active', b.dataset.smart === 'all'));
            activeRowKey = items[0].item.id;
        }
        if (items.length) await refreshLocal();
        if (mode !== 'library') return;
        if (items.length && own === selected) await showPaper(items[0].item, items[0].artifact);
        if (mode === 'library') {
            const summary = `已收录 ${items.length} 份 PDF${failures.length ? '；失败：' + failures.map(f => `${f.name} (${f.error})`).join('；') : ''}`;
            toast(summary, failures.length ? 'warn' : 'ok');
        }
    } finally { trigger.disabled = false; }
});

on('cmd-trigger', 'click', openCommandPalette);
on('cmd-close', 'click', () => el('cmd-dialog').close());

document.addEventListener('keydown', event => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        openCommandPalette();
        return;
    }
    // PDF arrow key page turning when not typing in an input
    if (pdfSession?.turn && !event.metaKey && !event.ctrlKey && !event.altKey) {
        const tag = document.activeElement?.tagName;
        if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
            if (event.key === 'ArrowLeft') { event.preventDefault(); void pdfSession.turn(-1); }
            else if (event.key === 'ArrowRight') { event.preventDefault(); void pdfSession.turn(1); }
        }
    }
});

on('new-folder', 'click', () => {
    el('folder-name').value = '';
    el('folder-status').textContent = '';
    el('folder-dialog').showModal();
    el('folder-name').focus();
});
on('cancel-folder', 'click', () => el('folder-dialog').close());
on('folder-form', 'submit', async event => {
    event.preventDefault();
    try {
        await api.createFolder(el('folder-name').value);
        el('folder-dialog').close();
        toast('已创建馆藏文件夹', 'ok');
        await refreshLocal();
    } catch (error) {
        el('folder-status').textContent = msg(error);
    }
});

const showMineruKey = status => {
    const elStatus = el('mineru-key-status');
    const source = status.source === 'environment' ? '使用环境变量' : status.configured ? '已配置' : '未配置';
    elStatus.textContent = status.warning ? `${source} · ${status.warning}` : source;
    elStatus.classList.toggle('is-ok', Boolean(status.configured));
};
async function saveMineruKey(value) {
    const input = el('mineru-key');
    const buttons = [...el('mineru-credentials').querySelectorAll('button')];
    for (const b of buttons) b.disabled = true;
    input.disabled = true;
    try {
        showMineruKey(await api.setMineruKey(value));
        input.value = '';
        toast(value ? 'MinerU Token 已保存' : '已清除本地 MinerU Token', 'ok');
    } catch (error) {
        el('mineru-key-status').textContent = msg(error);
    } finally {
        input.disabled = false;
        for (const b of buttons) b.disabled = false;
    }
}
on('mineru-credentials', 'submit', async event => {
    event.preventDefault();
    const value = el('mineru-key').value.trim();
    if (value) await saveMineruKey(value);
    else el('mineru-key-status').textContent = '请输入新 Token，或点击清除';
});
on('clear-mineru-key', 'click', () => saveMineruKey(''));

const showKey = status => {
    const elStatus = el('key-status');
    elStatus.textContent = status.warning || (status.configured ? '已配置' : '未配置');
    elStatus.classList.toggle('is-ok', Boolean(status.configured && !status.warning));
};

on('translation-preferences', 'submit', async event => {
    event.preventDefault();
    const select = el('translation-quality');
    const submit = el('translation-preferences').querySelector('button');
    select.disabled = submit.disabled = true;
    try {
        const { quality } = await api.setTranslationQuality(select.value);
        select.value = quality;
        el('translation-quality-status').textContent = '已保存；已有译文不变。';
        toast('翻译质量偏好已保存', 'ok');
    } catch (error) { el('translation-quality-status').textContent = msg(error); }
    finally { select.disabled = submit.disabled = false; }
});

on('pdf-pages-per-view', 'change', event => {
    const select = event.currentTarget;
    const count = Number(select.value);
    if (!pdfPageCounts.includes(count)) return;
    try { localStorage.setItem(pdfPagesKey, String(count)); }
    catch (error) { select.value = String(pdfPagesPerView); toast(`无法保存 PDF 阅读偏好：${msg(error)}`, 'error'); return; }
    pdfPagesPerView = count;
    void pdfSession?.refreshPages?.();
});

on('settings', 'click', async () => {
    el('pdf-pages-per-view').value = String(pdfPagesPerView);
    el('preferences').showModal();
    void loadTaskSettings();
    void api.mineruKeyStatus().then(showMineruKey).catch(error => { el('mineru-key-status').textContent = msg(error); });
    const qualityStatus = el('translation-quality-status');
    qualityStatus.textContent = '';
    const select = el('translation-quality');
    const submit = el('translation-preferences').querySelector('button');
    if (!submit.disabled) {
        select.disabled = submit.disabled = true;
        void api.translationSettings().then(({ quality }) => { select.value = quality; })
            .catch(error => { qualityStatus.textContent = msg(error); })
            .finally(() => { select.disabled = submit.disabled = false; });
    }
    try { showKey(await api.keyStatus()); }
    catch (error) { el('key-status').textContent = msg(error); }
});

on('credentials', 'submit', async event => {
    event.preventDefault();
    const input = el('key'), value = input.value.trim();
    if (!value) { el('key-status').textContent = '请输入新密钥，或点击清除'; return; }
    try {
        showKey(await api.setKey(value));
        input.value = '';
        toast('OpenAlex API Key 已保存', 'ok');
    } catch (error) { el('key-status').textContent = msg(error); }
});

on('clear-key', 'click', async () => {
    try {
        showKey(await api.setKey(''));
        el('key').value = '';
        toast('已清除 OpenAlex API Key', 'info');
    } catch (error) { el('key-status').textContent = msg(error); }
});

window.addEventListener('pagehide', closePdf);

/* Initial Boot */
syncLayout();
resetDetail();
notice('联合检索 OpenAlex 与 arXiv');
// Preload local library cache silently for ⌘K quick-jump
void api.list({ query: '', folder: 'all' }).then(res => { localItemsCache = res.items || []; }).catch(() => {});