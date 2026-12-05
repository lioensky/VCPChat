import { layoutPdfPage, cropPdfRegion } from '../services/pdfRegionLayout.mjs';
import { setupPaperFind, findInBody, findInPdf } from './paperFind.mjs';

const api = window.scholar;
const el = id => document.getElementById(id);

/* ==========================================================================
   Theme & Electron Titlebar Integration (Preserved 100%)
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
   Core DOM Helpers & Household Agent Registry
   ========================================================================== */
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

function button(text, run, cls = '') {
    const node = make('button', text, cls);
    node.type = 'button';
    node.addEventListener('click', async () => {
        node.disabled = true;
        try { await run(); } catch (error) { notice(msg(error)); }
        finally { node.disabled = false; }
    });
    return node;
}

const option = (text, value) => Object.assign(make('option', text), { value });


/* ==========================================================================
   App State
   ========================================================================== */
let mode = 'discover'; // 'discover' | 'library' | 'radar' | 'matrix'
let requestNumber = 0;
let selected = 0;
let page = 1;
let query = '';
let folders = [];
let smartFilter = 'all';
let studioTab = 'annotations';
let activeRowKey = '';
let currentPaperContext = null; // 仅持有当前正文版本的讨论和阅读节点
let pdfSession;


const kindNames = {
    html: '原生正文 · HTML',
    tei: 'PDF 提取稿 · TEI',
    pdf: 'PDF 原版',
    tex: 'TeX 源包（已归档）'
};


/* ==========================================================================
   PDF & Reader Reset Helpers (Preserved)
   ========================================================================== */
function closePdf() {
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
        make('p', '从左侧检索 OpenAlex / arXiv 或打开本地馆藏。家中 Agent 通过 ScholarController 发布的成果会显示在对应正文版本。')
    );
    const grid = make('div', null, 'empty-quick-grid');
    const cards = [
        ['在线检索论文', '输入关键词或 arXiv ID，即时预览并一键入库下载全文', () => { setMode('discover'); el('query').focus(); }],
        ['打开订阅雷达', '查看今日家中 Agent 初筛的 arXiv 必读推送', () => setMode('radar')],
        ['多篇横向矩阵', '让 AI 自动抽取多篇论文的方法、指标与局限做对比', () => setMode('matrix')]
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
   Left Catalog Rendering (Enhanced Paper Cards)
   ========================================================================== */
function showRows(items, local, append = false) {
    if (!append) el('results').replaceChildren();
    let filtered = items;
    if (local && smartFilter === 'offline') {
        filtered = items.filter(row => row.artifacts.some(a => a.kind !== 'tex'));
    }
    for (const row of filtered) {
        const r = row.record;
        const rowKey = local ? row.id : row.token;
        const item = make('li');
        const btn = make('button', null, 'paper-card-btn');
        btn.type = 'button';
        btn.dataset.rowKey = rowKey;
        if (rowKey === activeRowKey) btn.classList.add('is-active');

        const titleNode = make('div', r.title, 'paper-card-title');
        const authorsText = (r.authors || []).slice(0, 3).join('、') + ((r.authors || []).length > 3 ? ' 等' : '');
        const authorsNode = make('div', authorsText || '未知作者', 'paper-card-authors');

        const foot = make('div', null, 'paper-card-foot');
        if (r.date) foot.append(make('span', r.date.slice(0, 7), 'pill'));
        for (const src of (row.sources || [])) {
            foot.append(make('span', src, 'pill'));
        }
        if (local) {
            const offline = row.artifacts.some(a => a.kind !== 'tex');
            foot.append(make('span', offline ? '可离线精读' : '仅书目', offline ? 'pill is-offline' : 'pill'));
        } else if (row.saved) {
            foot.append(make('span', '已入库', 'pill is-saved'));
        }

        btn.append(titleNode, authorsNode, foot);
        btn.addEventListener('click', async () => {
            activeRowKey = rowKey;
            for (const other of el('results').querySelectorAll('.paper-card-btn.is-active')) {
                other.classList.remove('is-active');
            }
            btn.classList.add('is-active');
            btn.disabled = true;
            try { await (local ? showPaper(row) : showResult(row)); }
            catch (error) { notice(msg(error)); }
            finally { btn.disabled = false; }
        });
        item.append(btn);
        el('results').append(item);
    }
}

async function refreshLocal() {
    const own = ++requestNumber;
    const folder = el('folders').value || 'all';
    const result = await api.list({ query, folder });
    if (mode !== 'library' || own !== requestNumber) return;
    folders = result.folders;
    el('folders').replaceChildren(
        option('全部文件夹', 'all'),
        option('未分类', 'none'),
        ...folders.map(f => option(f.name, String(f.id)))
    );
    el('folders').value = folder;
    notice(result.items.length ? `${result.items.length} 篇本地馆藏` : '当前筛选范围内暂无论文');
    showRows(result.items, true);
}

async function search(append = false) {
    if (!query) { notice('输入标题、主题或 arXiv ID'); return; }
    const own = ++requestNumber;
    const next = append ? page + 1 : 1;
    el('more').hidden = true;
    if (!append) el('results').replaceChildren();
    notice('正在联合检索 OpenAlex 与 arXiv…');
    try {
        const result = await api.search({ query, page: next });
        if (own !== requestNumber || mode !== 'discover') return;
        page = next;
        showRows(result.items, false, append);
        notice([`${result.items.length} 条结果`, ...result.warnings].join(' · '));
        el('more').hidden = !result.hasMore;
    } catch (error) {
        if (own === requestNumber) notice(msg(error));
    }
}

/* ==========================================================================
   Paper Hero, AI Executive Dossier & Block-Level Annotation Wrapper
   ========================================================================== */
function renderPaperHero(record, extraKicker = []) {
    paperFind.setSource(null);
    detail.replaceChildren();
    detail.parentElement.scrollTop = 0;

    const hero = make('div', null, 'paper-hero');
    const kicker = make('div', null, 'paper-kicker');
    if (record.date) kicker.append(make('span', record.date, 'pill'));
    if (record.arxiv) kicker.append(make('span', `arXiv:${record.arxiv}`, 'pill is-saved'));
    if (record.doi) kicker.append(make('span', `DOI: ${record.doi}`, 'pill'));
    for (const badge of extraKicker) kicker.append(badge);

    hero.append(kicker, make('h1', record.title));

    if (record.authors?.length) {
        hero.append(make('div', record.authors.join(' · '), 'paper-authors-row'));
    }

    if (record.tags?.length) {
        const tagsRow = make('div', null, 'paper-tags-row');
        for (const t of record.tags.slice(0, 8)) tagsRow.append(make('span', t, 'tag-chip'));
        hero.append(tagsRow);
    }

    detail.append(hero);
    return hero;
}

function discussionEntry(row) {
    const card = make('article', null, 'scholar-discussion-entry');
    card.append(make('strong', row.author, 'agent-name'), make('div', row.text, 'thread-msg-text scholarly-text'));
    return card;
}

function wrapAnnotatableBlock(contentNode, blockId) {
    const wrapper = make('div', null, 'annotatable-block');
    wrapper.dataset.blockId = blockId;
    if (/^H[2-5]$/.test(contentNode.tagName)) wrapper.classList.add('is-heading');
    wrapper.append(contentNode);
    return wrapper;
}

function drawDiscussion(ctx) {
    const { scope, rows, dossier, comments, reader, status } = ctx;
    status.textContent = ctx.error || (scope ? `${scope.kind.toUpperCase()} · ${rows.filter(row => row.type === 'review').length} 条审阅` : '尚无本地正文');
    status.classList.toggle('is-error', Boolean(ctx.error));
    for (const [host, type, empty] of [[dossier, 'review', '还没有 Agent 审阅'], [comments, 'comment', '还没有 Agent 评论']]) {
        const cards = rows.filter(row => row.type === type).map(discussionEntry);
        host.replaceChildren(...(cards.length ? cards : [make('p', scope ? empty : '入库并获取正文后，Agent 可以发布成果。', 'scholar-discussion-empty')]));
    }
    if (scope && scope.kind !== 'pdf') {
        const byTarget = new Map();
        for (const row of rows) if (row.type === 'annotation') {
            if (!byTarget.has(row.target)) byTarget.set(row.target, []);
            byTarget.get(row.target).push(row);
        }
        reader.querySelectorAll('.inline-thread-drawer, .scholar-annotation-trigger').forEach(node => node.remove());
        for (const block of reader.querySelectorAll('.annotatable-block')) {
            const group = byTarget.get(Number(block.dataset.blockId.slice(6))) || [];
            if (!group.length) continue;
            const drawer = make('aside', null, 'inline-thread-drawer');
            drawer.hidden = !ctx.openBlocks.has(block.dataset.blockId);
            drawer.append(...group.map(discussionEntry));
            const trigger = button(`批注 ${group.length}`, () => {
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

function beginDiscussion(scope, reader, outline) {
    const dossier = make('div', null, 'scholar-discussion-list');
    const comments = make('div', null, 'scholar-discussion-list');
    const status = make('p', null, 'scholar-discussion-meta');
    status.setAttribute('role', 'status');
    const ctx = { scope, reader, outline, dossier, comments, status, rows: [], openBlocks: new Set() };
    currentPaperContext = ctx;
    const review = make('section', null, 'ai-dossier');
    const head = make('div', null, 'ai-dossier-head');
    const forum = make('section', null, 'paper-comments-section');
    const heading = make('div', null, 'scholar-discussion-heading');
    heading.append(make('h2', 'AI 审阅'), status);
    const actions = make('div', null, 'scholar-discussion-actions');
    if (scope) actions.append(button('复制制品标识', async () => {
        await navigator.clipboard.writeText(JSON.stringify(scope));
        notice('已复制馆藏 ID、hash 与 kind，可交给 Agent 阅读并发布。');
    }, 'scholar-discussion-action'), button('刷新', () => refreshDiscussion(ctx, true), 'scholar-discussion-action'));
    const jump = make('a', '评论区 ↓');
    jump.href = '#scholar-comments';
    jump.addEventListener('click', event => {
        event.preventDefault();
        forum.focus({ preventScroll: true });
        forum.scrollIntoView({ block: 'start' });
    });
    actions.append(jump);
    head.append(heading, actions);
    review.append(head, dossier);
    forum.id = 'scholar-comments';
    forum.tabIndex = -1;
    const forumHead = make('div', null, 'ai-dossier-head');
    forumHead.append(make('h2', 'AI 评论区'));
    forum.append(forumHead, comments);
    reader.before(review);
    reader.after(forum);
    drawDiscussion(ctx);
    void refreshDiscussion(ctx);
}

const discussionTimer = setInterval(() => {
    if (document.visibilityState === 'visible' && (mode === 'discover' || mode === 'library')) void refreshDiscussion(currentPaperContext);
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

/* ==========================================================================
   Abstract & Result / Paper Views (Preserves ALL window.scholar APIs)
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
    renderPaperHero(row.record, [make('span', '在线检索预览', 'pill')]);

    const toolbar = make('div', null, 'paper-toolbar');
    const leftGroup = make('div', null, 'paper-toolbar-group');
    for (const [label, download, cls] of [
        ['入库并下载可读正文', true, 'btn-primary'],
        [row.saved ? '打开已有馆藏' : '仅收藏书目', false, '']
    ]) {
        leftGroup.append(button(label, async () => {
            const item = await api.save(row.token);
            if (own !== selected) return;
            if (!download) return showPaper(item);
            notice('正在获取全文…');
            try {
                const result = await api.download({ id: item.id, mode: 'read' });
                if (own === selected) await showPaper(result.item, result.artifact, result.warnings);
            } catch (error) {
                if (own === selected) { await showPaper(item); notice(`书目已入库。${msg(error)}`); }
            }
        }, cls));
    }
    const rightGroup = make('div', null, 'paper-toolbar-group');
    rightGroup.append(button('加入对比矩阵', () => {
        notice(`已将《${row.record.title.slice(0, 24)}…》加入横向对比矩阵`);
    }));
    toolbar.append(leftGroup, rightGroup);

    const reader = renderAbstractBlock(row.record);
    detail.append(toolbar, reader);
    beginDiscussion(null, reader, [{ id: 'abstract', text: '摘要 · Abstract', level: 2 }]);
}

async function showPaper(item, artifact, warnings = []) {
    const own = ++selected;
    closePdf();
    currentPaperContext = null;
    renderStudio();

    renderPaperHero(item.record, [
        make('span', item.artifacts.some(a => a.kind !== 'tex') ? '本地已缓存' : '本地书目', 'pill is-offline')
    ]);

    // Primary Action Toolbar
    const toolbar = make('div', null, 'paper-toolbar');
    const leftGroup = make('div', null, 'paper-toolbar-group');
    const rightGroup = make('div', null, 'paper-toolbar-group');

    const status = make('p', warnings.join('；'), 'muted');
    status.setAttribute('role', 'status');
    status.style.margin = '0 0 10px';
    status.style.fontSize = '12.5px';

    const label = make('label', '移至文件夹 ');
    label.style.fontSize = '12.5px';
    const folder = make('select');
    if (mode !== 'library') {
        const local = await api.list();
        if (own !== selected) return;
        folders = local.folders;
    }
    folder.append(option('未分类', ''), ...folders.map(f => option(f.name, String(f.id))));
    folder.value = item.folder ?? '';
    let currentFolder = folder.value;
    folder.addEventListener('change', async () => {
        folder.disabled = true;
        try {
            await api.move({ id: item.id, folder: folder.value ? Number(folder.value) : null });
            currentFolder = folder.value;
            if (mode === 'library') await refreshLocal();
        } catch (error) {
            folder.value = currentFolder;
            status.textContent = msg(error);
        } finally {
            folder.disabled = false;
        }
    });
    label.append(folder);
    leftGroup.append(label);

    if (item.record.source !== 'local') for (const [labelText, downloadMode, cls] of [
        ['下载可读正文', 'read', 'btn-primary'],
        ['下载 PDF', 'pdf', ''],
        ['归档 TeX', 'tex', '']
    ]) {
        rightGroup.append(button(labelText, async () => {
            status.textContent = '正在下载…';
            try {
                const result = await api.download({ id: item.id, mode: downloadMode });
                if (own === selected) {
                    if (mode === 'library') await refreshLocal();
                    if (own === selected) await showPaper(result.item, result.artifact, result.warnings);
                }
            } catch (error) {
                if (own === selected) status.textContent = msg(error);
            }
        }, cls));
    }

    toolbar.append(leftGroup, rightGroup);

    const available = item.artifacts.find(a => a.kind === 'html')
        || item.artifacts.find(a => a.kind === 'pdf')
        || item.artifacts.find(a => a.kind === 'tei');
    const file = artifact?.kind === 'tex' ? available : artifact || available;

    const copies = make('div', null, 'artifact-bar');
    for (const f of item.artifacts) {
        const caption = `${kindNames[f.kind]} · ${f.revision}`;
        if (f.kind === 'tex') {
            copies.append(make('span', caption, 'artifact-pill'));
        } else {
            const isCurrent = file && f.hash === file.hash && f.kind === file.kind;
            copies.append(button(caption, () => showPaper(item, f), 'artifact-pill' + (isCurrent ? ' is-current' : '')));
        }
    }

    detail.append(toolbar, copies, status);

    const reader = make('div', null, 'prose');
    detail.append(reader);

    const outlineItems = [];

    if (artifact?.kind === 'tex') {
        status.textContent = '已归档 TeX 源包；当前版本不执行 TeX 编译。';
    }

    if (!file) {
        reader.append(renderAbstractBlock(item.record));
        outlineItems.push({ id: 'abstract', text: '摘要 · Abstract', level: 2 });
    } else {
        if (file.kind === 'tei') {
            reader.append(make('p', '这是从 PDF 提取的文本，公式、上下标和表格可能失真。请用上方「下载 PDF」或切换到「PDF 原版」核对。', 'muted'));
        }
        try {
            if (file.kind === 'pdf') {
                await openPdf(item.id, file.hash, reader, own);
            } else {
                const blocks = await api.read({ id: item.id, hash: file.hash, kind: file.kind });
                if (own === selected) {
                    const body = make('article', null, 'paper-body');
                    blocks.forEach((block, index) => {
                        const blockId = `block-${index + 1}`;
                        const renderedNode = readingBlock(block);
                        if (block.type === 'heading') {
                            outlineItems.push({ id: blockId, text: block.text, level: Math.min(4, Math.max(2, Number(block.level) || 2)) });
                        }
                        body.append(wrapAnnotatableBlock(renderedNode, blockId));
                    });
                    reader.append(body);
                    paperFind.setSource({ scan: value => findInBody(body, value) });
                }
            }
        } catch (error) {
            if (own === selected) reader.append(make('p', msg(error), 'muted'));
        }
    }

    if (own === selected) beginDiscussion(file ? { id: item.id, hash: file.hash, kind: file.kind } : null, reader, outlineItems);
}

/* ==========================================================================
   Structured Math, Inline, Table & PDF Renderers (Preserved 100%)
   ========================================================================== */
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
    const toolbar = make('div', null, 'paper-toolbar');
    const stage = make('div');
    const marker = make('span', '', 'pill');
    const status = make('p', null, 'muted');
    status.setAttribute('role', 'status');
    let number = 1, mixed = false, serial = 0;
    const prev = button('上一页', () => turn(-1));
    const next = button('下一页', () => turn(1));
    const source = button('PDF 原版', () => switchMode(false));
    const regions = button('文字 + 图表提取', () => switchMode(true));
    const g1 = make('div', null, 'paper-toolbar-group'); g1.append(prev, marker, next);
    const g2 = make('div', null, 'paper-toolbar-group'); g2.append(source, regions);
    toolbar.append(g1, g2);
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
        toolbar.scrollIntoView({ block: 'start' });
        number = page;
        await render();
    };
    async function turn(delta) { number = Math.max(1, Math.min(doc.numPages, number + delta)); await render(); }
    async function switchMode(value) { mixed = value; await render(); }
    async function render() {
        const version = ++serial;
        const pageNumber = number, regionView = mixed;
        const current = () => session === pdfSession && version === serial;
        session.draw?.cancel();
        marker.textContent = `${pageNumber} / ${doc.numPages}`;
        source.setAttribute('aria-pressed', String(!regionView));
        regions.setAttribute('aria-pressed', String(regionView));
        status.textContent = '正在渲染页面…';
        stage.replaceChildren();
        try {
            const pdfPage = await doc.getPage(pageNumber);
            if (!current()) return;
            const base = pdfPage.getViewport({ scale: 1 });
            const viewport = pdfPage.getViewport({ scale: Math.min(2.4, 1600 / Math.max(base.width, base.height)) });
            const canvas = make('canvas');
            canvas.width = Math.ceil(viewport.width);
            canvas.height = Math.ceil(viewport.height);
            const draw = pdfPage.render({ canvas, viewport });
            session.draw = draw;
            await draw.promise;
            if (!current()) return;
            if (!regionView) { stage.append(canvas); status.textContent = ''; return; }
            const [textContent, operatorList] = await Promise.all([pdfPage.getTextContent(), pdfPage.getOperatorList()]);
            if (!current()) return;
            const { blocks } = layoutPdfPage({ viewport: base, textContent, operatorList, ops: lib.OPS, pageNumber });
            let pixels = 0;
            for (const block of blocks) {
                if (block.type === 'text') { stage.append(make('p', block.text, 'pdf-text')); continue; }
                const [l, t, r, b] = block.box;
                pixels += (r - l) * (b - t) * canvas.width * canvas.height;
                if (pixels > 4_000_000) continue;
                const fig = make('figure');
                const crop = cropPdfRegion(canvas, block.box);
                if (!crop) continue;
                fig.append(crop, make('figcaption', block.caption || (block.type === 'page-image' ? '文本层不足 · 整页回退' : `第 ${pageNumber} 页 · 图像候选`)));
                stage.append(fig);
            }
            status.textContent = '版面识别为候选结果。未识别的图表或存在疑义的位置，请切回原版核对。';
        } catch (error) {
            if (current()) status.textContent = '处理失败：' + msg(error);
        }
    }
    await render();
}

/* ==========================================================================
   Zone 3: Right AI Studio (Annotations / Co-Reader Chat / Outline)
   ========================================================================== */
function renderStudio() {
    const body = el('studio-body');
    body.replaceChildren();
    document.querySelectorAll('.studio-tab').forEach(btn => {
        btn.setAttribute('aria-selected', String(btn.dataset.studioTab === studioTab));
    });
    if (!currentPaperContext) {
        body.append(make('p', '选择一篇论文以查看批注和结构大纲。', 'muted'));
        return;
    }
    const { rows, outline, scope } = currentPaperContext;
    if (studioTab === 'outline') {
        if (!outline.length) body.append(make('p', '当前视图没有结构化章节大纲。', 'muted'));
        for (const item of outline) body.append(button(item.text, () => jumpToBlock(item.id), `outline-item level-${item.level}`));
        return;
    }
    const notes = rows.filter(row => row.type === 'annotation');
    if (!notes.length) body.append(make('p', '暂无 Agent 批注。', 'muted'));
    for (const row of notes) {
        const card = discussionEntry(row);
        card.classList.add('studio-card');
        const pdf = scope.kind === 'pdf';
        card.prepend(button(pdf ? `第 ${row.target} 页` : `正文块 ${row.target}`, () => pdf ? pdfSession?.jumpToPage?.(row.target) : jumpToBlock(`block-${row.target}`), 'studio-card-quote'));
        body.append(card);
    }
}

/* ==========================================================================
   Full-Screen Concept Stages: AI Radar (Subscriptions) & Synthesis Matrix
   ========================================================================== */
const radarSubscriptions = [
    { name: 'arXiv · cs.CL / cs.AI', freq: '每日 08:30', active: true },
    { name: '关键词 · Test-Time Compute', freq: '实时触发', active: true },
    { name: '作者追踪 · Andrej Karpathy 等', freq: '新文即推', active: true },
    { name: 'HuggingFace Daily Papers', freq: '每日精选', active: true }
];

const radarFeedItems = [
    {
        score: '96% 匹配',
        source: 'arXiv cs.AI · 今日新文',
        title: 'Test-Time Recursive Verification for Long-Horizon Agentic Reasoning',
        authors: 'L. Chen, M. Takahashi, S. Patel · 2026-12',
        agentNote: 'Euler 预审：提出轻量级递归验证器，在几乎不增加显存的前提下将长程推理准确率提升 14.2%，与你最近关注的 Agent 规划高度契合。',
        searchSeed: 'Test-Time Recursive Verification'
    },
    {
        score: '92% 匹配',
        source: 'arXiv cs.LG · 开源代码',
        title: 'Sparse Memory Routing in Multi-Agent Collaborative World Models',
        authors: 'H. Wu, A. Rossi, K. Tanaka · 2026-12',
        agentNote: 'Kernel 预审：代码已随文开源，稀疏记忆路由支持在消费级显卡上运行 8 个并发 Agent 共享上下文，建议直接拉入「本地馆藏」。',
        searchSeed: 'Sparse Memory Routing Multi-Agent'
    },
    {
        score: '88% 匹配',
        source: 'OpenAlex · 高引追踪',
        title: 'Formalizing Epistemic Uncertainty in Automated Peer Review Pipelines',
        authors: 'E. Lindqvist, R. Gomez · 2026-11',
        agentNote: 'Reviewer #2 预审：这篇专门研究多 Agent 审稿时的“回音室效应”和不确定性校准，对设计你的 AI 论文评论区有直接参考价值。',
        searchSeed: 'Automated Peer Review Uncertainty'
    }
];

function renderRadarStage() {
    const stage = el('radar-stage');
    stage.replaceChildren();
    const wrap = make('div', null, 'stage-container');

    const hero = make('div', null, 'stage-hero');
    const left = make('div');
    left.append(
        make('h1', 'AI 订阅雷达 · Daily Research Radar'),
        make('p', '今日已自动扫描 248 篇 arXiv / OpenAlex 新文，家中 Agent 编队已根据你的馆藏兴趣初筛出 3 篇高价值候选。')
    );
    const addSubBtn = make('button', '+ 新建订阅源（关键词 / 作者 / 分类）', 'btn-primary');
    addSubBtn.type = 'button';
    addSubBtn.addEventListener('click', () => {
        radarSubscriptions.unshift({ name: `自定义追踪 · Agentic UI #${radarSubscriptions.length + 1}`, freq: '每日自动预审', active: true });
        renderRadarStage();
    });
    hero.append(left, addSubBtn);

    const layout = make('div', null, 'radar-layout');

    // Left Subscriptions Sidebar
    const side = make('div', null, 'radar-sidebar-card');
    side.append(make('strong', '我的订阅源与自动规则'));
    for (const sub of radarSubscriptions) {
        const row = make('div', null, 'sub-item');
        const info = make('div');
        info.append(make('div', sub.name), make('small', sub.freq, 'muted'));
        const toggle = make('span', sub.active ? '运行中' : '暂停', sub.active ? 'pill is-offline' : 'pill');
        row.append(info, toggle);
        side.append(row);
    }

    // Right Triage Feed
    const feed = make('div', null, 'radar-feed');
    for (const item of radarFeedItems) {
        const card = make('article', null, 'radar-paper-card');
        const meta = make('div', null, 'paper-kicker');
        meta.append(make('span', item.score, 'pill is-score'), make('span', item.source, 'pill'));
        card.append(meta, make('h3', item.title), make('div', item.authors, 'muted'));
        card.append(make('div', item.agentNote, 'radar-agent-note'));

        const acts = make('div', null, 'paper-toolbar-group');
        const goSearch = make('button', '去在线检索并入库', 'btn-primary');
        goSearch.type = 'button';
        goSearch.addEventListener('click', () => {
            setMode('discover');
            query = item.searchSeed;
            el('query').value = query;
            search();
        });
        const dismiss = make('button', '标记已阅', 'btn-ghost');
        dismiss.type = 'button';
        dismiss.addEventListener('click', () => card.remove());
        acts.append(goSearch, dismiss);
        card.append(acts);
        feed.append(card);
    }

    layout.append(side, feed);
    wrap.append(hero, layout);
    stage.append(wrap);
}

const matrixColumns = ['论文', '核心假设 / 机制', '关键基准与收益', '算力与复现成本', '家中 Agent 综合评级'];
const matrixRows = [
    ['Recursive Verification (2026)', '推理期递归自检 + 动态算力分配', '长程规划 +14.2%，幻觉率 -31%', '低 · 推理期插件即可接入', '★ 9.1 · 强烈建议精读'],
    ['Sparse Memory Routing (2026)', '多 Agent 共享稀疏键值对记忆池', '吞吐提升 2.7×，跨任务迁移 +9.4%', '中 · 单机 8 卡可复现', '★ 8.7 · 工程价值极高'],
    ['Epistemic Peer Review (2026)', '多角色对抗辩论 + 校准置信度输出', '审稿一致性提升 22%', '极低 · 纯提示词与轻量分类器', '★ 8.4 · 适合评论区参考']
];

function renderMatrixStage() {
    const stage = el('matrix-stage');
    stage.replaceChildren();
    const wrap = make('div', null, 'stage-container');

    const hero = make('div', null, 'stage-hero');
    const left = make('div');
    left.append(
        make('h1', '论文横向对比矩阵 · AI Synthesis Matrix'),
        make('p', '像操作智能表格一样对比多篇馆藏论文：任意新增一列研究维度，让 Agent 自动阅读全文并抽取结构化结论。')
    );

    const addColForm = make('form', null, 'paper-toolbar-group');
    const colInput = make('input');
    colInput.placeholder = '输入新维度，如：数据隐私 / 开源协议…';
    const addBtn = make('button', '+ AI 新增提取列', 'btn-primary');
    addBtn.type = 'submit';
    addColForm.append(colInput, addBtn);
    addColForm.addEventListener('submit', event => {
        event.preventDefault();
        const name = colInput.value.trim();
        if (!name) return;
        matrixColumns.push(name);
        matrixRows.forEach(r => r.push(`Agent 概念提取：已针对「${name}」定位原文对应段落并摘要。`));
        renderMatrixStage();
    });

    hero.append(left, addColForm);

    const tableWrap = make('div', null, 'matrix-wrap');
    const table = make('table', null, 'matrix-table');
    const thead = make('thead');
    const hr = make('tr');
    for (const col of matrixColumns) hr.append(make('th', col));
    thead.append(hr);
    const tbody = make('tbody');
    for (const row of matrixRows) {
        const tr = make('tr');
        row.forEach((cell, i) => {
            const td = make('td', cell);
            if (i === 0) td.style.fontWeight = '640';
            tr.append(td);
        });
        tbody.append(tr);
    }
    table.append(thead, tbody);
    tableWrap.append(table);

    wrap.append(hero, tableWrap);
    stage.append(wrap);
}

/* ==========================================================================
   Workspace Mode Switching & Command Palette (⌘K)
   ========================================================================== */
async function setMode(value) {
    mode = value;
    requestNumber++;

    const isReaderMode = value === 'discover' || value === 'library';
    el('workspace').classList.toggle('full-view', !isReaderMode);
    el('catalog').hidden = !isReaderMode || el('catalog-toggle').getAttribute('aria-expanded') === 'false';
    el('reader-pane').hidden = !isReaderMode;
    el('studio-pane').hidden = !isReaderMode || el('studio-toggle').getAttribute('aria-expanded') === 'false';
    el('radar-stage').hidden = value !== 'radar';
    el('matrix-stage').hidden = value !== 'matrix';

    el('discover').setAttribute('aria-pressed', String(value === 'discover'));
    el('library').setAttribute('aria-pressed', String(value === 'library'));
    el('nav-radar').setAttribute('aria-pressed', String(value === 'radar'));
    el('nav-matrix').setAttribute('aria-pressed', String(value === 'matrix'));

    if (value === 'radar') { renderRadarStage(); return; }
    if (value === 'matrix') { renderMatrixStage(); return; }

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
    const commands = [
        { label: '切换到 · 在线检索 (OpenAlex + arXiv)', hint: 'Discover', run: () => setMode('discover') },
        { label: '切换到 · 本地馆藏库', hint: 'Library', run: () => setMode('library') },
        { label: '打开 · AI 订阅雷达 (今日 6 篇推荐)', hint: 'Radar', run: () => setMode('radar') },
        { label: '打开 · 论文横向对比矩阵', hint: 'Matrix', run: () => setMode('matrix') },
        { label: '切换 · 段落级 AI 批注显示', hint: 'Annotations', run: () => el('annotations-toggle').click() },
        { label: '切换 · 右侧 Agent 伴读工作台', hint: 'Studio', run: () => el('studio-toggle').click() },
        { label: '打开 · 学术与 Agent 编队设置', hint: 'Settings', run: () => el('settings').click() }
    ];
    function renderList(filter = '') {
        list.replaceChildren();
        const q = filter.trim().toLowerCase();
        for (const cmd of commands.filter(c => !q || c.label.toLowerCase().includes(q) || c.hint.toLowerCase().includes(q))) {
            const btn = make('button', null, 'cmd-item');
            btn.type = 'button';
            btn.append(make('strong', cmd.label), make('span', cmd.hint));
            btn.addEventListener('click', () => { dialog.close(); cmd.run(); });
            list.append(btn);
        }
    }
    input.value = '';
    input.oninput = () => renderList(input.value);
    renderList();
    dialog.showModal();
    input.focus();
}

/* ==========================================================================
   Event Wiring (Preserves ALL Original Events + New UI Controls)
   ========================================================================== */
const on = (id, event, fn) => el(id).addEventListener(event, async evt => {
    try { await fn(evt); } catch (error) { notice(msg(error)); }
});

on('search', 'submit', event => {
    event.preventDefault();
    query = el('query').value.trim();
    return mode === 'discover' ? search() : refreshLocal();
});

on('catalog-toggle', 'click', () => {
    const catalog = el('catalog');
    const willHide = !catalog.hidden;
    catalog.hidden = willHide;
    el('workspace').classList.toggle('reading-only', willHide);
    el('catalog-toggle').setAttribute('aria-expanded', String(!willHide));
});

on('studio-toggle', 'click', () => {
    const studio = el('studio-pane');
    const willHide = !studio.hidden;
    studio.hidden = willHide;
    el('workspace').classList.toggle('studio-hidden', willHide);
    el('studio-toggle').setAttribute('aria-expanded', String(!willHide));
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
        if (mode === 'library') notice(`已收录 ${items.length} 份 PDF（相同文件复用已有条目）${failures.length ? '；' + failures.map(f => `${f.name}：${f.error}`).join('；') : ''}`);
    } finally { trigger.disabled = false; }
});

document.querySelectorAll('.smart-pill[data-smart]').forEach(btn => {
    btn.addEventListener('click', () => {
        smartFilter = btn.dataset.smart;
        document.querySelectorAll('.smart-pill[data-smart]').forEach(b => b.classList.toggle('active', b === btn));
        if (mode === 'library') void refreshLocal();
    });
});

document.querySelectorAll('.studio-tab').forEach(btn => {
    btn.addEventListener('click', () => {
        studioTab = btn.dataset.studioTab;
        renderStudio();
    });
});


on('cmd-trigger', 'click', openCommandPalette);
on('cmd-close', 'click', () => el('cmd-dialog').close());
document.addEventListener('keydown', event => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        openCommandPalette();
    }
});

on('new-folder', 'click', () => {
    el('folder-name').value = '';
    el('folder-status').textContent = '';
    el('folder-dialog').showModal();
});
on('cancel-folder', 'click', () => el('folder-dialog').close());
on('folder-form', 'submit', async event => {
    event.preventDefault();
    try {
        await api.createFolder(el('folder-name').value);
        el('folder-dialog').close();
        await refreshLocal();
    } catch (error) {
        el('folder-status').textContent = msg(error);
    }
});

const showKey = status => { el('key-status').textContent = status.warning || (status.configured ? '已配置' : '未配置'); };
on('settings', 'click', async () => {
    el('preferences').showModal();
    try { showKey(await api.keyStatus()); }
    catch (error) { el('key-status').textContent = msg(error); }
});
on('credentials', 'submit', async event => {
    event.preventDefault();
    const input = el('key'), value = input.value.trim();
    if (!value) { el('key-status').textContent = '请输入新密钥，或点击清除'; return; }
    try { showKey(await api.setKey(value)); input.value = ''; }
    catch (error) { el('key-status').textContent = msg(error); }
});
on('clear-key', 'click', async () => {
    try { showKey(await api.setKey('')); el('key').value = ''; }
    catch (error) { el('key-status').textContent = msg(error); }
});

window.addEventListener('pagehide', closePdf);

/* Initial Boot */
resetDetail();
notice('联合检索 OpenAlex 与 arXiv');
