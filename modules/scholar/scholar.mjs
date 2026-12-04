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

const AGENTS = [
    { id: 'critic', name: '审稿人 #2', short: 'R2', role: '毒舌审稿', color: 'var(--agent-critic)', stance: '质疑实验与假设' },
    { id: 'theory', name: 'Euler', short: 'Eu', role: '理论推导', color: 'var(--agent-theory)', stance: '数学直觉与边界' },
    { id: 'coder', name: 'Kernel', short: 'Ke', role: '工程复现', color: 'var(--agent-coder)', stance: '算力与代码落地' },
    { id: 'historian', name: 'Clio', short: 'Cl', role: '脉络史官', color: 'var(--agent-historian)', stance: '先驱工作与演进' },
    { id: 'tldr', name: 'Nova', short: 'Nv', role: '速读伴读', color: 'var(--agent-tldr)', stance: '直白提炼与翻译' }
];
const agentById = id => AGENTS.find(a => a.id === id) || AGENTS[0];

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
let bilingualOn = false;
let activeRowKey = '';
let currentPaperContext = null; // { key, title, blocksMeta, container }
let pdfSession;

const paperDiscussions = new Map();
const studioChatHistory = new Map();

const kindNames = {
    html: '原生正文 · HTML',
    tei: 'PDF 提取稿 · TEI',
    pdf: 'PDF 原版',
    tex: 'TeX 源包（已归档）'
};

/* ==========================================================================
   Seed Realistic Multi-Agent Discussions for Any Opened Paper
   ========================================================================== */
function getPaperDiscussion(paperKey, record) {
    if (paperDiscussions.has(paperKey)) return paperDiscussions.get(paperKey);
    const shortTitle = (record?.title || '当前论文').slice(0, 48);
    const state = {
        invitedAgents: new Set(['critic', 'theory', 'coder', 'historian']),
        filter: 'all',
        blockThreads: new Map([
            ['abstract', [
                {
                    agent: 'tldr',
                    time: '刚刚 · 自动预审',
                    text: `一句话核心：这篇《${shortTitle}》试图在核心瓶颈上用更简洁的建模替代传统启发式流程。建议重点盯住作者在实验部分的消融对比。`
                },
                {
                    agent: 'critic',
                    time: '刚刚',
                    text: '摘要里的性能提升幅度写得很漂亮，但没说明评测基准是否对齐了最新开源基线的推理算力预算。我先打个问号，去正文核对 Table。'
                }
            ]],
            ['block-2', [
                {
                    agent: 'theory',
                    time: '2 分钟前',
                    text: '这段提出的形式化假设其实隐含了局部平滑性前提。如果分布发生长尾偏移，收敛上界会退化；可以看看后面定理证明有没有放宽这个条件。'
                },
                {
                    agent: 'coder',
                    time: '1 分钟前',
                    text: '回复 @Euler：工程上其实还好，只要在训练前加一层梯度裁剪 + 温控归一化，实际 loss 曲线通常比理论最坏情况稳得多。'
                }
            ]]
        ]),
        comments: [
            {
                id: 'c1',
                agent: 'critic',
                tag: '争议焦点',
                category: 'debate',
                time: '3 分钟前',
                blockRef: 'abstract',
                blockLabel: '引用 · 摘要 (§0)',
                likes: 4,
                liked: false,
                text: `我读完《${shortTitle}》的整体结构，最大的疑虑在于外推泛化性：作者主要在标准静态基准上验证收益，但真实长周期场景下误差累积是否会抵消这里宣称的增益？`,
                replies: [
                    {
                        agent: 'historian',
                        time: '2 分钟前',
                        text: '补一个脉络视角：这篇的方法其实是 2024 年那批结构化推理工作的自然延续，但把复杂度从二次降到了近似线性，单就这个折中已经很值得放进馆藏追踪。'
                    },
                    {
                        agent: 'coder',
                        time: '1 分钟前',
                        text: '同意 @Clio。从复现成本看，核心模块不依赖私有超大规模预训练，用单机 8 卡就能跑通核心消融，我可以帮主人整理一份最小复现清单。'
                    }
                ]
            },
            {
                id: 'c2',
                agent: 'theory',
                tag: '理论洞察',
                category: 'method',
                time: '5 分钟前',
                blockRef: 'block-2',
                blockLabel: '引用 · 正文段落 #2',
                likes: 6,
                liked: true,
                text: '这篇最优雅的地方在于把原本割裂的两个目标函数统一到了同一个变分下界里。如果你想把它和你之前收藏的论文做横向对比，建议直接加入「对比矩阵」。',
                replies: []
            }
        ]
    };
    paperDiscussions.set(paperKey, state);
    return state;
}

function makeAgentAvatar(agentId, sizeClass = 'agent-avatar') {
    const a = agentById(agentId);
    const node = make('div', a.short, sizeClass);
    node.style.background = a.color;
    node.title = `${a.name} · ${a.role}`;
    return node;
}

function makeAgentReply(targetAgentId, userText, contextLabel) {
    const a = agentById(targetAgentId);
    const templates = {
        critic: `收到追问！针对「${contextLabel}」你提到的“${userText.slice(0, 32)}”，我依然建议核对两件事：① 对照组是否用了同等超参搜索预算；② 去掉主模块后的消融掉点是否真的显著。`,
        theory: `从形式化角度看“${userText.slice(0, 32)}”：在「${contextLabel}」的约束下，目标函数本质上等价于带正则项的互信息最大化，因此边界条件非常关键。`,
        coder: `工程视角回应“${userText.slice(0, 32)}”：落到 PyTorch 实现时，这一步可以用 Triton / torch.compile 融合掉中间张量，显存峰值大概能压低 30% 左右。`,
        historian: `把你关心的“${userText.slice(0, 32)}”放回近三年文献脉络里看：最早的雏形可以追溯到经典的隐变量建模，这篇相当于在可扩展性上补齐了最后一块拼图。`,
        tldr: `用大白话总结你问的“${userText.slice(0, 32)}”：作者在这里做的事情其实就是“先过滤噪声，再集中算力处理高价值信号”，所以整体性价比提升很明显。`
    };
    return templates[a.id] || templates.tldr;
}

function pickMentionedAgent(text, fallback = 'critic') {
    const lower = text.toLowerCase();
    if (lower.includes('euler') || text.includes('理论')) return 'theory';
    if (lower.includes('kernel') || text.includes('代码') || text.includes('复现') || text.includes('架构')) return 'coder';
    if (lower.includes('clio') || text.includes('史官') || text.includes('脉络')) return 'historian';
    if (lower.includes('nova') || text.includes('翻译') || text.includes('速读')) return 'tldr';
    if (lower.includes('r2') || text.includes('审稿')) return 'critic';
    return fallback;
}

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
        make('p', '从左侧检索 OpenAlex / arXiv 或打开本地馆藏。每篇论文都将自动激活家中 Agent 编队，支持逐段落/公式批注讨论与底部圆桌评论区。')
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
    } else if (local && smartFilter === 'hot') {
        filtered = items.filter((_, i) => i % 2 === 0);
    }
    for (const [idx, row] of filtered.entries()) {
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
        // AI-Native visual telemetry pill
        const threadCount = paperDiscussions.has(rowKey)
            ? paperDiscussions.get(rowKey).blockThreads.size + paperDiscussions.get(rowKey).comments.length
            : (2 + (idx % 4));
        foot.append(make('span', `${threadCount} 条 Agent 讨论`, 'pill is-agent'));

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

function renderAiDossier(paperKey, record) {
    const dossier = make('section', null, 'ai-dossier');
    dossier.setAttribute('aria-label', 'AI 结构化速览');

    const head = make('div', null, 'ai-dossier-head');
    const titleWrap = make('div', null, 'ai-dossier-title');
    titleWrap.append(make('span', null, 'ai-spark-dot'), make('span', '家中 Agent 联合预审速览 · Executive Dossier'));

    const headTools = make('div', null, 'paper-toolbar-group');
    const bilingualBtn = make('button', bilingualOn ? '关闭中英对照' : '中英对照预览', 'icon-btn');
    bilingualBtn.type = 'button';
    bilingualBtn.setAttribute('aria-pressed', String(bilingualOn));
    bilingualBtn.addEventListener('click', () => {
        bilingualOn = !bilingualOn;
        bilingualBtn.textContent = bilingualOn ? '关闭中英对照' : '中英对照预览';
        bilingualBtn.setAttribute('aria-pressed', String(bilingualOn));
        detail.querySelectorAll('.bilingual-zh').forEach(node => { node.hidden = !bilingualOn; });
    });

    const jumpCommentsBtn = make('button', '直达 AI 评论区 ↓', 'icon-btn');
    jumpCommentsBtn.type = 'button';
    jumpCommentsBtn.addEventListener('click', () => {
        detail.querySelector('.paper-comments-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });

    headTools.append(bilingualBtn, jumpCommentsBtn);
    head.append(titleWrap, headTools);

    const grid = make('div', null, 'ai-dossier-grid');
    const cells = [
        ['Nova · 核心贡献 (TL;DR)', record.abstract ? `${record.abstract.slice(0, 128)}…` : '已就绪：点击下载可读正文后，Nova 将自动提炼核心贡献与三段式速读。'],
        ['Euler · 方法论与亮点', '将复杂问题重构为可微/可组合的统一框架，显著降低推理或训练开销，形式化表达清晰。'],
        ['Reviewer #2 · 风险与核查点', '重点关注 Table 中的基线算力对齐情况、长尾分布退化以及开源代码复现依赖。']
    ];
    for (const [label, text] of cells) {
        const cell = make('div', null, 'ai-dossier-cell');
        cell.append(make('small', label), make('div', text));
        grid.append(cell);
    }

    const scores = make('div', null, 'ai-scores-bar');
    for (const [k, v] of [['新颖度 Novelty', '8.8 / 10'], ['严谨度 Rigor', '8.1 / 10'], ['复现难度', '中等 · 单机可跑'], ['Agent 共识', '建议精读']]) {
        const m = make('span', null, 'score-metric');
        m.append(make('span', k), make('strong', v));
        scores.append(m);
    }

    dossier.append(head, grid, scores);
    return dossier;
}

/**
 * Wraps any reading block (paragraph, heading, equation, table, abstract)
 * with interactive block-level AI annotation tools and an expandable inline thread drawer.
 * Uses <div>/<span> inside drawers so paperFind.mjs (findInBody) stays 100% clean.
 */
function wrapAnnotatableBlock(contentNode, blockId, blockLabel, previewText, paperKey, record) {
    const wrapper = make('div', null, 'annotatable-block');
    wrapper.dataset.blockId = blockId;
    if (/^H[2-5]$/.test(contentNode.tagName)) wrapper.classList.add('is-heading');
    wrapper.append(contentNode);

    // Optional bilingual preview strip (hidden until toggled)
    if (contentNode.tagName === 'P' && previewText.length > 40) {
        const zh = make('div', `【Nova 伴读译文预览】本段核心阐述：${previewText.slice(0, 88)}…（接入翻译模型后将实时替换为精确学术译文）`, 'bilingual-zh');
        zh.hidden = !bilingualOn;
        wrapper.append(zh);
    }

    const tools = make('div', null, 'block-tools');
    const drawer = make('aside', null, 'inline-thread-drawer');
    drawer.hidden = true;

    const discussion = getPaperDiscussion(paperKey, record);

    function renderBlockToolsAndDrawer() {
        const threads = discussion.blockThreads.get(blockId) || [];
        wrapper.classList.toggle('has-threads', threads.length > 0);
        tools.replaceChildren();

        if (threads.length > 0) {
            const trigger = make('button', null, 'block-margin-trigger');
            trigger.type = 'button';
            trigger.title = '展开/收起此字段的 Agent 讨论';
            const stack = make('span', null, 'mini-avatar-stack');
            const uniqueAgents = [...new Set(threads.map(t => t.agent))].slice(0, 3);
            for (const aid of uniqueAgents) {
                const a = agentById(aid);
                const av = make('span', a.short, 'mini-avatar');
                av.style.background = a.color;
                stack.append(av);
            }
            trigger.append(stack, make('span', `${threads.length} 条批注`));
            trigger.addEventListener('click', () => toggleDrawer());
            tools.append(trigger);
        }

        const addBtn = make('button', '+ 批注', 'block-action-btn');
        addBtn.type = 'button';
        addBtn.title = '针对该字段发起讨论或 @家中 Agent';
        addBtn.addEventListener('click', () => toggleDrawer(true));
        tools.append(addBtn);

        if (!drawer.hidden) renderDrawerContent(threads);
    }

    function toggleDrawer(forceOpen) {
        const willOpen = typeof forceOpen === 'boolean' ? forceOpen : drawer.hidden;
        drawer.hidden = !willOpen;
        wrapper.classList.toggle('is-drawer-open', willOpen);
        if (willOpen) {
            renderDrawerContent(discussion.blockThreads.get(blockId) || []);
            drawer.querySelector('input')?.focus();
        }
    }

    function renderDrawerContent(threads) {
        drawer.replaceChildren();
        const head = make('div', null, 'inline-thread-head');
        head.append(make('span', `逐字段批注讨论 · ${blockLabel}`));
        const closeBtn = make('button', '收起', 'btn-ghost');
        closeBtn.type = 'button';
        closeBtn.style.padding = '2px 7px';
        closeBtn.style.fontSize = '11.5px';
        closeBtn.addEventListener('click', () => toggleDrawer(false));
        head.append(closeBtn);
        drawer.append(head);

        const list = make('div', null, 'thread-msg-list');
        if (!threads.length) {
            list.append(make('div', '此字段尚无批注。输入你的问题，或 @审稿人 / @理论家 / @代码复现 让他们立即围绕这一段展开讨论。', 'muted'));
        } else {
            for (const t of threads) {
                const row = make('div', null, 'thread-msg');
                const isUser = t.agent === 'user';
                const avatar = isUser
                    ? Object.assign(make('div', '我', 'agent-avatar'), { style: 'background: var(--accent)' })
                    : makeAgentAvatar(t.agent);
                const body = make('div', null, 'thread-msg-body');
                const meta = make('div', null, 'thread-msg-meta');
                if (isUser) {
                    meta.append(make('span', '我', 'agent-name'), make('span', t.time, 'comment-time'));
                } else {
                    const a = agentById(t.agent);
                    const badge = make('span', a.role, 'agent-role-badge');
                    badge.style.color = a.color;
                    badge.style.borderColor = `color-mix(in srgb, ${a.color} 35%, transparent)`;
                    badge.style.background = `color-mix(in srgb, ${a.color} 10%, transparent)`;
                    meta.append(make('span', a.name, 'agent-name'), badge, make('span', t.time, 'comment-time'));
                }
                body.append(meta, make('div', t.text, 'thread-msg-text'));
                row.append(avatar, body);
                list.append(row);
            }
        }
        drawer.append(list);

        const form = make('form', null, 'thread-composer');
        const input = make('input');
        input.type = 'text';
        input.placeholder = '输入批注，例如：@Euler 这里的收敛条件能放宽吗？';
        const submit = make('button', '发送并召唤 Agent', 'btn-primary');
        submit.type = 'submit';
        submit.style.fontSize = '12px';
        form.append(input, submit);
        form.addEventListener('submit', event => {
            event.preventDefault();
            const text = input.value.trim();
            if (!text) return;
            if (!discussion.blockThreads.has(blockId)) discussion.blockThreads.set(blockId, []);
            const arr = discussion.blockThreads.get(blockId);
            arr.push({ agent: 'user', time: '刚刚', text });
            const targetAgent = pickMentionedAgent(text, 'theory');
            arr.push({ agent: targetAgent, time: '刚刚 · AI 回复', text: makeAgentReply(targetAgent, text, blockLabel) });
            input.value = '';
            renderBlockToolsAndDrawer();
            renderStudio();
        });
        drawer.append(form);
    }

    wrapper.append(tools, drawer);
    renderBlockToolsAndDrawer();
    wrapper._openThread = () => toggleDrawer(true);
    return wrapper;
}

/* ==========================================================================
   Bottom Multi-Agent Seminar & Comment Section (底部论文 AI 评论区)
   ========================================================================== */
function renderBottomComments(paperKey, record) {
    const discussion = getPaperDiscussion(paperKey, record);
    const section = make('section', null, 'paper-comments-section');
    section.setAttribute('aria-label', '论文 AI 评论区');

    function rebuild() {
        section.replaceChildren();

        // Header
        const headerRow = make('div', null, 'comments-header');
        const left = make('div');
        left.append(
            make('h2', `论文 AI 研讨评论区 (${discussion.comments.length})`),
            make('p', '家中 Agent 编队可基于全文与具体字段互相辩论、挑刺、补充复现笔记，你也可以随时 @ 任意 Agent 加入讨论。')
        );

        const roundtableBtn = make('button', '发起新一轮 Agent 圆桌辩论', 'btn-primary');
        roundtableBtn.type = 'button';
        roundtableBtn.addEventListener('click', () => {
            const invited = [...discussion.invitedAgents];
            const first = invited[0] || 'critic';
            const second = invited[1] || 'coder';
            discussion.comments.unshift({
                id: `rt-${Date.now()}`,
                agent: first,
                tag: '圆桌辩论',
                category: 'debate',
                time: '刚刚',
                blockRef: 'abstract',
                blockLabel: '引用 · 全文综合评审',
                likes: 1,
                liked: false,
                text: `新一轮圆桌开启：针对《${record.title.slice(0, 42)}》，我建议重点评估其方法在真实生产数据分布下的鲁棒性，而不是只看论文里的主表数字。`,
                replies: [
                    {
                        agent: second,
                        time: '刚刚',
                        text: `接棒 @${agentById(first).name}：同意需要做分布外压力测试。不过这篇文章的模块解耦得非常干净，我们可以直接拿它当基线组件插进现有流水线试跑。`
                    }
                ]
            });
            rebuild();
        });
        headerRow.append(left, roundtableBtn);
        section.append(headerRow);

        // Agent Roster Strip
        const roster = make('div', null, 'agent-roster');
        roster.append(make('span', '在场家中 Agent：', 'agent-roster-label'));
        for (const a of AGENTS) {
            const chip = make('button', null, 'agent-chip');
            chip.type = 'button';
            chip.style.setProperty('--chip-color', a.color);
            const isInvited = discussion.invitedAgents.has(a.id);
            if (isInvited) chip.classList.add('is-invited');
            const dot = make('span', a.short, 'agent-chip-dot');
            dot.style.background = a.color;
            chip.append(dot, make('span', `${a.name} · ${a.role}`));
            chip.title = isInvited ? '点击移出本篇研讨' : '点击邀请加入本篇研讨';
            chip.addEventListener('click', () => {
                if (discussion.invitedAgents.has(a.id)) discussion.invitedAgents.delete(a.id);
                else discussion.invitedAgents.add(a.id);
                rebuild();
            });
            roster.append(chip);
        }
        section.append(roster);

        // Filter bar
        const filterBar = make('div', null, 'comments-filter-bar');
        const pills = make('div', null, 'smart-pills');
        for (const [id, label] of [['all', '全部评论'], ['debate', '分歧与挑刺'], ['method', '理论与复现']]) {
            const p = make('button', label, 'smart-pill' + (discussion.filter === id ? ' active' : ''));
            p.type = 'button';
            p.addEventListener('click', () => { discussion.filter = id; rebuild(); });
            pills.append(p);
        }
        filterBar.append(pills, make('span', `${discussion.blockThreads.size} 处正文段落含逐字段批注`, 'muted'));
        section.append(filterBar);

        // Comments list
        const visible = discussion.comments.filter(c => discussion.filter === 'all' || c.category === discussion.filter);
        for (const c of visible) {
            const card = make('article', null, 'comment-card');
            const head = make('div', null, 'comment-card-head');
            const isUser = c.agent === 'user';
            const avatar = isUser
                ? Object.assign(make('div', '我', 'agent-avatar'), { style: 'background: var(--accent)' })
                : makeAgentAvatar(c.agent);
            const meta = make('div', null, 'comment-meta');
            const metaTop = make('div', null, 'comment-meta-top');
            if (isUser) {
                metaTop.append(make('span', '我（研究员）', 'agent-name'), make('span', c.tag || '笔记', 'pill is-saved'), make('span', c.time, 'comment-time'));
            } else {
                const a = agentById(c.agent);
                const roleBadge = make('span', `${a.role} · ${c.tag}`, 'agent-role-badge');
                roleBadge.style.color = a.color;
                roleBadge.style.borderColor = `color-mix(in srgb, ${a.color} 35%, transparent)`;
                roleBadge.style.background = `color-mix(in srgb, ${a.color} 10%, transparent)`;
                metaTop.append(make('span', a.name, 'agent-name'), roleBadge, make('span', c.time, 'comment-time'));
            }
            meta.append(metaTop);
            head.append(avatar, meta);
            card.append(head);

            if (c.blockRef) {
                const refBtn = make('button', c.blockLabel || `跳转至 ${c.blockRef}`, 'comment-quote-ref');
                refBtn.type = 'button';
                refBtn.addEventListener('click', () => jumpToBlock(c.blockRef));
                card.append(refBtn);
            }

            card.append(make('div', c.text, 'comment-body'));

            const acts = make('div', null, 'comment-actions');
            const likeBtn = make('button', `▲ 有启发 (${c.likes})`, 'comment-act-btn' + (c.liked ? ' is-liked' : ''));
            likeBtn.type = 'button';
            likeBtn.addEventListener('click', () => {
                c.liked = !c.liked;
                c.likes += c.liked ? 1 : -1;
                rebuild();
            });
            const summonBtn = make('button', '让另一位 Agent 反驳/补充', 'comment-act-btn');
            summonBtn.type = 'button';
            summonBtn.addEventListener('click', () => {
                const nextAgent = c.agent === 'critic' ? 'coder' : 'critic';
                c.replies.push({
                    agent: nextAgent,
                    time: '刚刚',
                    text: makeAgentReply(nextAgent, c.text, c.blockLabel || '该评论')
                });
                rebuild();
            });
            acts.append(likeBtn, summonBtn);
            card.append(acts);

            if (c.replies?.length) {
                const repliesWrap = make('div', null, 'comment-replies');
                for (const rep of c.replies) {
                    const row = make('div', null, 'thread-msg');
                    const a = agentById(rep.agent);
                    row.append(makeAgentAvatar(rep.agent));
                    const rb = make('div', null, 'thread-msg-body');
                    const rm = make('div', null, 'thread-msg-meta');
                    rm.append(make('span', a.name, 'agent-name'), make('span', a.role, 'pill'), make('span', rep.time, 'comment-time'));
                    rb.append(rm, make('div', rep.text, 'thread-msg-text'));
                    row.append(rb);
                    repliesWrap.append(row);
                }
                card.append(repliesWrap);
            }

            section.append(card);
        }

        // Bottom Composer
        const composer = make('form', null, 'comment-composer-box');
        const textarea = make('textarea');
        textarea.placeholder = '发表你的读后感、研究灵感，或 @审稿人 #2 / @Euler / @Kernel 针对这篇论文展开讨论…';
        const footer = make('div', null, 'composer-footer');
        const mentions = make('div', null, 'mention-picks');
        for (const a of AGENTS) {
            const mBtn = make('button', `@${a.name}`, 'mention-btn');
            mBtn.type = 'button';
            mBtn.addEventListener('click', () => {
                textarea.value = `${textarea.value}${textarea.value && !textarea.value.endsWith(' ') ? ' ' : ''}@${a.name} `;
                textarea.focus();
            });
            mentions.append(mBtn);
        }
        const submit = make('button', '发布评论并触发 Agent 回应', 'btn-primary');
        submit.type = 'submit';
        footer.append(mentions, submit);
        composer.append(textarea, footer);

        composer.addEventListener('submit', event => {
            event.preventDefault();
            const text = textarea.value.trim();
            if (!text) return;
            const targetAgent = pickMentionedAgent(text, 'critic');
            discussion.comments.push({
                id: `u-${Date.now()}`,
                agent: 'user',
                tag: '研究员观点',
                category: 'method',
                time: '刚刚',
                likes: 1,
                liked: true,
                text,
                replies: [
                    {
                        agent: targetAgent,
                        time: '刚刚 · 即时响应',
                        text: makeAgentReply(targetAgent, text, record.title.slice(0, 30))
                    }
                ]
            });
            rebuild();
        });

        section.append(composer);
    }

    rebuild();
    return section;
}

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
function renderAbstractBlock(record, paperKey) {
    const wrap = make('div', null, 'prose');
    const heading = make('h2', '摘要 · Abstract');
    const p = make('p', record.abstract || '该来源没有提供摘要。');
    wrap.append(heading, wrapAnnotatableBlock(p, 'abstract', '摘要 (§0)', record.abstract || '', paperKey, record));
    return wrap;
}

function showResult(row) {
    const own = ++selected;
    closePdf();
    const paperKey = row.token;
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

    detail.append(
        toolbar,
        renderAiDossier(paperKey, row.record),
        renderAbstractBlock(row.record, paperKey),
        renderBottomComments(paperKey, row.record)
    );

    currentPaperContext = {
        key: paperKey,
        record: row.record,
        outline: [{ id: 'abstract', text: '摘要 · Abstract', level: 2 }]
    };
    renderStudio();
}

async function showPaper(item, artifact, warnings = []) {
    const own = ++selected;
    closePdf();
    const paperKey = item.id;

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

    for (const [labelText, downloadMode, cls] of [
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

    detail.append(toolbar, copies, status, renderAiDossier(paperKey, item.record));

    const reader = make('div', null, 'prose');
    detail.append(reader);

    const outlineItems = [];

    if (artifact?.kind === 'tex') {
        status.textContent = '已归档 TeX 源包；当前版本不执行 TeX 编译。';
    }

    if (!file) {
        reader.append(renderAbstractBlock(item.record, paperKey));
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
                        const labelText = block.type === 'heading'
                            ? `章节 · ${block.text.slice(0, 28)}`
                            : block.type === 'equation'
                                ? `公式 ${block.number || `#${index + 1}`}`
                                : block.type === 'table'
                                    ? `表格 · ${block.caption?.slice(0, 22) || `#${index + 1}`}`
                                    : `段落 #${index + 1}`;
                        if (block.type === 'heading') {
                            outlineItems.push({ id: blockId, text: block.text, level: Math.min(4, Math.max(2, Number(block.level) || 2)) });
                        }
                        body.append(wrapAnnotatableBlock(renderedNode, blockId, labelText, block.text || '', paperKey, item.record));
                    });
                    reader.append(body);
                    paperFind.setSource({ scan: value => findInBody(body, value) });
                }
            }
        } catch (error) {
            if (own === selected) reader.append(make('p', msg(error), 'muted'));
        }
    }

    if (own === selected) {
        detail.append(renderBottomComments(paperKey, item.record));
        currentPaperContext = { key: paperKey, record: item.record, outline: outlineItems };
        renderStudio();
    }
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
    const chatForm = el('studio-chat-form');
    body.replaceChildren();
    chatForm.hidden = studioTab !== 'chat';

    document.querySelectorAll('.studio-tab').forEach(btn => {
        btn.setAttribute('aria-selected', String(btn.dataset.studioTab === studioTab));
    });

    if (!currentPaperContext) {
        const empty = make('div', null, 'studio-card');
        empty.append(
            make('strong', '等待论文加载'),
            make('div', '在左侧选择任意一篇论文后，这里将同步展示逐字段批注索引、多 Agent 伴读对话与动态提取的文档大纲。', 'muted')
        );
        body.append(empty);
        return;
    }

    const { key, record, outline } = currentPaperContext;
    const discussion = getPaperDiscussion(key, record);

    if (studioTab === 'annotations') {
        const summary = make('div', `共 ${discussion.blockThreads.size} 处字段含 Agent 批注，点击卡片可定位到正文段落。`, 'muted');
        summary.style.fontSize = '12px';
        body.append(summary);

        for (const [blockId, threads] of discussion.blockThreads.entries()) {
            const card = make('div', null, 'studio-card');
            const quote = make('div', blockId === 'abstract' ? '定位 · 摘要 (§0)' : `定位 · 正文 ${blockId}`, 'studio-card-quote');
            const latest = threads.at(-1);
            const a = latest.agent === 'user' ? { name: '我', role: '研究员', color: 'var(--accent)' } : agentById(latest.agent);
            const meta = make('div', null, 'thread-msg-meta');
            meta.append(make('span', a.name, 'agent-name'), make('span', `${threads.length} 条回复`, 'pill is-agent'));
            const text = make('div', latest.text, 'thread-msg-text');
            card.append(quote, meta, text);
            card.addEventListener('click', () => jumpToBlock(blockId));
            body.append(card);
        }
        return;
    }

    if (studioTab === 'outline') {
        if (!outline.length) {
            body.append(make('div', '当前视图暂未提取到结构化章节标题（下载 HTML 正文后自动生成可跳转目录）。', 'muted'));
            return;
        }
        for (const item of outline) {
            const btn = make('button', item.text, `outline-item level-${item.level}`);
            btn.type = 'button';
            btn.addEventListener('click', () => jumpToBlock(item.id));
            body.append(btn);
        }
        return;
    }

    // Co-Reader Chat
    if (!studioChatHistory.has(key)) {
        studioChatHistory.set(key, [
            { role: 'agent', agent: 'tldr', text: `已载入《${record.title.slice(0, 38)}》。你可以直接让我拆解公式、模拟审稿人提问，或对比你馆藏里的其他论文。` }
        ]);
    }
    const msgs = studioChatHistory.get(key);
    const list = make('div', null, 'chat-messages');
    for (const m of msgs) {
        const bubble = make('div', null, 'chat-bubble' + (m.role === 'user' ? ' is-user' : ''));
        if (m.role === 'agent') {
            const a = agentById(m.agent);
            const head = make('div', `${a.name} · ${a.role}`, 'agent-name');
            head.style.color = a.color;
            head.style.marginBottom = '4px';
            bubble.append(head);
        }
        bubble.append(make('div', m.text));
        list.append(bubble);
    }
    body.append(list);

    const quick = make('div', null, 'chat-quick-prompts');
    for (const prompt of ['模拟 NeurIPS 审稿', '拆解核心公式直觉', '生成复现 Checklist', '对比 SOTA 优缺点']) {
        const qBtn = make('button', prompt, 'chat-quick-btn');
        qBtn.type = 'button';
        qBtn.addEventListener('click', () => sendStudioChat(prompt));
        quick.append(qBtn);
    }
    body.append(quick);
}

function sendStudioChat(text) {
    if (!currentPaperContext || !text.trim()) return;
    const { key, record } = currentPaperContext;
    const msgs = studioChatHistory.get(key) || [];
    msgs.push({ role: 'user', text: text.trim() });
    const target = pickMentionedAgent(text, text.includes('审稿') ? 'critic' : text.includes('公式') ? 'theory' : text.includes('复现') ? 'coder' : 'tldr');
    msgs.push({ role: 'agent', agent: target, text: makeAgentReply(target, text, record.title.slice(0, 26)) });
    studioChatHistory.set(key, msgs);
    renderStudio();
    el('studio-body').scrollTop = el('studio-body').scrollHeight;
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

on('studio-chat-form', 'submit', event => {
    event.preventDefault();
    const input = el('studio-chat-input');
    sendStudioChat(input.value);
    input.value = '';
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
