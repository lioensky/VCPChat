import { metricChart, sliceViewport } from './metric-slice.mjs';
// 双曲场图的界面。mountAtlas(container, source) 把整个界面挂进 container；
// source.get(route) 取数据（Chat 里经主进程转到后端插件，命令行预览时直接请求本机服务）。
// 两个视图：全景（半径取实际数值，角度按近邻排布）和查询（横轴夹角、纵轴半径，等距离线取自精确距离）。
// 交互：滚轮缩放、拖动平移、点选节点；说明和详情都在右侧栏，不做悬停提示。
// 全景默认二维；三维按需载入，复用快照、选中项和详情，不接管查询投影。
// 检索回放（window-controller.mjs、replay-player.mjs）用到这里两处：
//   options.replayEntry / replayPanel / onBrowseField：窗口把“检索回放”的入口和面板交进来，接进页头和主体；
//   options.replay：回放的播放器另挂两份只画全景底图的实例，每一帧用 setReplayFrame 告诉它该亮哪些点、画哪些线。

const TAU = Math.PI * 2;
const FLAG_ENTRY = 1;
const FLAG_DIRECTION = 2;
const FLAG_SHELL = 4;
const KIND_NAME = { tag: 'Tag 场', chunk: 'Chunk 场' };
const PLATE = { tag: 'PLATE I', chunk: 'PLATE II', query: 'PLATE III' };
const NOTE = {
    panorama: '半径取自训练快照；沿圆周按近邻排布，角度差不代表距离。右键拖动可平移，按住 Shift 拖动可框选放大。',
    query: '横轴是与查询方向的夹角，纵轴是节点半径；同一条虚线上的点到查询等距。',
};
const FOCUS_SHARE = 0.7;      // 展开的话题团占整圈的比例
const MOTION_MS = 220;        // 展开、收起时节点移动的时长
const MINI = 172;             // 缩略图的边长
const NEAR = 10;              // 指针离节点多近算点中（像素）
const REASON = { insufficient_neighbors: '近邻不足，没有算出残差。' };

function el(doc, tag, className = '', text = null) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

const fixed = (value, digits) => (value == null || Number.isNaN(value) ? '—' : Number(value).toFixed(digits));

/**
 * 展开一个话题团时角度怎么变，返回“排布给的角度 → 画出来的角度”。
 * 这一团拉宽到占整圈的 FOCUS_SHARE，其余的按同一个比例压窄；正上方的接缝不动，环上的先后次序不变。
 * group 是 { start, end }（弧度），count 是节点总数；group 为空时原样返回。
 */
export function focusMap(group, count) {
    if (!group) return a => a;
    const pad = Math.PI / Math.max(1, count);       // 半个节点的间距：只有一个节点的团也有宽度
    const from = Math.max(0, group.start - pad);
    const to = Math.min(TAU, group.end + pad);
    const span = to - from;
    const wide = Math.max(span, TAU * FOCUS_SHARE);
    if (wide >= TAU - 1e-6) return a => a;
    const inside = wide / span;
    const outside = (TAU - wide) / (TAU - span);
    return a => (a <= from ? a * outside : a <= to ? from * outside + (a - from) * inside : from * outside + wide + (a - to) * outside);
}

export function mountAtlas(container, source, options = {}) {
    const doc = container.ownerDocument;
    const win = doc.defaultView;
    const root = el(doc, 'div', 'wa-root');
    // 开在自己的无边框窗口里时，页头兼作拖动窗口的地方。
    if (options.ownWindow) root.dataset.window = 'true';
    container.replaceChildren(root);

    // ---------- 骨架 ----------
    const head = el(doc, 'header', 'wa-head');
    const title = el(doc, 'div', 'wa-title');
    title.append(el(doc, 'span', 'wa-title-main', '双曲场图'), el(doc, 'span', 'wa-title-sub', 'WARPED FIELD ATLAS'));
    const kindSeg = el(doc, 'div', 'wa-seg');
    const viewSeg = el(doc, 'div', 'wa-seg');
    const dimensionSeg = el(doc, 'div', 'wa-seg wa-dimension');
    dimensionSeg.setAttribute('role', 'group');
    dimensionSeg.setAttribute('aria-label', '全景维度');
    const submodeSeg = el(doc, 'div', 'wa-seg wa-submode');
    submodeSeg.setAttribute('role', 'group');
    submodeSeg.setAttribute('aria-label', '三维视图模式');
    submodeSeg.hidden = true;
    const search = el(doc, 'div', 'wa-search');
    const searchInput = el(doc, 'input');
    searchInput.type = 'text';
    searchInput.placeholder = '按名称查找';
    searchInput.spellcheck = false;
    const searchList = el(doc, 'div', 'wa-search-list');
    searchList.hidden = true;
    search.append(searchInput, searchList);
    const reset = el(doc, 'button', 'wa-reset', '复位');
    reset.type = 'button';
    head.append(title, kindSeg, viewSeg, dimensionSeg, submodeSeg);
    if (options.replayEntry) head.append(options.replayEntry);
    head.append(reset, search);
    if (options.windowControls) head.append(options.windowControls);
    const body = el(doc, 'div', 'wa-body');
    const stage = el(doc, 'div', 'wa-stage');
    const canvas = el(doc, 'canvas');
    // 指针下面那个节点的圈和名称单独画在上面这一层：指针移动时只重画这一层，下面几万个点的底图不动。
    const hoverCanvas = el(doc, 'canvas', 'wa-hover-layer');
    // 缩略图：全景图放大到看不全整圈时出现在左上角，框出当前看到的范围，在上面拖动就移动画面。
    const mini = el(doc, 'canvas', 'wa-mini');
    mini.hidden = true;
    // 三维顶部轻量化导航条：返回历史、星系/航区面包屑、跨场返回、当前层级与慢请求提示。
    const nav3D = el(doc, 'div', 'wa-3d-nav');
    nav3D.hidden = true;
    const navCrumbs = el(doc, 'div', 'wa-3d-crumbs');
    const navStatus = el(doc, 'div', 'wa-3d-status');
    nav3D.append(navCrumbs, navStatus);

    // 三维底部轻量图例与对数缩放标尺（与 Mnemosyne 天文台呼应）
    const bottom3D = el(doc, 'div', 'wa-3d-bottom');
    bottom3D.hidden = true;
    const legend3D = el(doc, 'div', 'wa-3d-legend');
    legend3D.innerHTML = '<span><i class="wa-dot-sea"></i>色相 · 话题团</span><span><i class="wa-dot-ring"></i>环 · 可进入</span><span><i class="wa-dot-gold"></i>金色 · 选中</span>';
    const rail3D = el(doc, 'div', 'wa-3d-rail');
    const zoomMinus = el(doc, 'button', 'wa-3d-rail-btn', '−');
    zoomMinus.type = 'button';
    zoomMinus.setAttribute('aria-label', '缩小');
    const zoomRange = el(doc, 'input', 'wa-3d-range');
    zoomRange.type = 'range';
    zoomRange.min = '-74';   // log2(0.6) * 100 ≈ -73.7
    zoomRange.max = '632';   // log2(80) * 100 ≈ 632.2
    zoomRange.value = '0';
    zoomRange.setAttribute('aria-label', '对数缩放倍率');
    const zoomPlus = el(doc, 'button', 'wa-3d-rail-btn', '+');
    zoomPlus.type = 'button';
    zoomPlus.setAttribute('aria-label', '放大');
    const zoomOutput = el(doc, 'output', 'wa-3d-zoom', '1.00×');
    const zoomReset = el(doc, 'button', 'wa-3d-rail-btn', '⌖');
    zoomReset.type = 'button';
    zoomReset.title = '正视复位 (Home)';
    zoomReset.setAttribute('aria-label', '复位');
    rail3D.append(zoomMinus, zoomRange, zoomPlus, zoomOutput, zoomReset);
    bottom3D.append(legend3D, rail3D);

    const plate = el(doc, 'div', 'wa-plate');
    const plateMark = el(doc, 'div', 'wa-plate-mark');
    const plateNote = el(doc, 'div', 'wa-plate-note');
    plate.append(plateMark, plateNote);
    const message = el(doc, 'div', 'wa-message');
    message.hidden = true;
    // measure only the drawing stage; its caption belongs below the canvas.
    const plotColumn = el(doc, 'div', 'wa-plot-column');
    stage.append(canvas, hoverCanvas, mini, nav3D, bottom3D, message);
    plotColumn.append(stage, plate);
    const side = el(doc, 'aside', 'wa-side');
    body.append(plotColumn, side);
    if (options.replayPanel) body.append(options.replayPanel);
    root.append(head, body);

    const style = win.getComputedStyle(root);
    const token = (name, fallback) => style.getPropertyValue(name).trim() || fallback;
    const readColors = () => ({
        ink: token('--wa-ink-0', '#14110e'), ink1: token('--wa-ink-1', '#20252a'),
        line: token('--wa-line', '#3b342b'), lineSoft: token('--wa-line-soft', '#2f2a23'),
        text: token('--wa-text', '#ece3d3'), text2: token('--wa-text-2', '#b4a893'), text3: token('--wa-text-3', '#7d7262'),
        terra: token('--wa-terra', '#c35f2c'), terraHi: token('--wa-terra-hi', '#db7a43'), onTerra: token('--wa-on-terra', '#171a1d'),
        mark: token('--wa-mark', '#dea06c'),
        umber: token('--wa-umber', '#9b795d'), light: doc.body.classList.contains('light-theme'),
    });
    let color = readColors();
    const fontBody = token('--wa-font', '"MiSans", "Noto Sans SC", "Microsoft YaHei", sans-serif');
    const fontLetter = token('--wa-font-letter', '"PT Serif", Georgia, serif');
    const font = (px, weight = 400, family = fontBody) => `${weight} ${px}px ${family}`;

    // ---------- 状态 ----------
    // 回放用的实例：{ kind, paint(ctx, frame, position, color, layer, view), pick(id), steered() }。它只画一个场的全景，没有页头和右侧栏。
    const replay = options.replay || null;
    let replayFrame = null;     // 播放器这一帧要画的内容，见 setReplayFrame
    let replayTint = null;      // 回放画光晕用的颜色换算，主题换了就重算
    const state = {
        kind: replay?.kind === 'chunk' ? 'chunk' : 'tag', view: 'panorama', dimension: '2d',
        submode3D: 'science', // 'science' | 'explore'
        focus3D: {},          // kind -> 聚焦话题团下标（null 表示全景）
        focusSector3D: {},    // kind -> 探索模式聚焦航区下标（null 表示未进入航区）
        fields: {},           // kind -> /field 的结果
        fieldGen: { tag: 0, chunk: 0 }, // 快照加载代次，防止过期响应错配
        clusters: false,      // 是否画出只属于思维簇的节点。默认不画（请求带 scope=diary），打开后是快照里的全部节点
        available: {},        // kind -> /status 里的条目
        selected: null,       // { kind, index, id, outside, fieldRef, generation }
        detail: null,         // 当前选中节点的详情
        lines: 'river',       // 选中 Tag 时画哪种连线：river | navigation | none
        showAllRiver: false,  // Tag River 连线是否展开全量（默认显示权重最高前 8 条）
        marks: { entry: true, direction: true, shell: false },
        query: {},            // kind -> 整理过的查询结果
        k: 10,
        camera: {},           // kind -> 全景图的镜头 { scale, x, y }
        window: {},           // kind -> 查询视图的夹角范围 [from, to]
        focus: {},            // kind -> 展开的话题团序号，没有展开就是 null
        nearby: null,         // 2D 上一次点下去的地方附近的节点 { kind, indices, total }
        lens: null,           // 3D 点击冻结的歧义候选透镜（绝不自动选中第一项）
        crossOrigin: null,    // 跨场跳转来源快照 { fromKind, fromSubmode, fromSelected, fromFocus, fromSector, fromCamera, fromFieldRef, fromLabel }
        directory: null,      // Chunk 场当前浏览的来源目录
    };
    const still = win.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
    const LENS_PAGE_SIZE = 6;
    const RIVER_DEFAULT_LIMIT = 8;
    let disposed = false;
    let frame = 0;
    let size = { width: 0, height: 0, ratio: 1 };
    // 这一帧画出来的节点（点选和指针高亮用）。节点上到十万个时每帧新建十万个对象太慢，所以用三条定长数组。
    // 找指针附近的节点不逐个比：画面按 GRID_CELL 像素分格，每格一条链（gridHead 是格里最后放进去的，gridNext 接着往前），只看指针周围几格。
    const GRID_CELL = 24;
    let hitIndex = new Int32Array(0);
    let hitX = new Float32Array(0);
    let hitY = new Float32Array(0);
    let gridNext = new Int32Array(0);
    let gridHead = new Int32Array(0);
    let gridColumns = 0;
    let gridLines = 0;
    let hitCount = 0;
    function resetHits(capacity) {
        if (hitIndex.length < capacity) {
            hitIndex = new Int32Array(capacity);
            hitX = new Float32Array(capacity);
            hitY = new Float32Array(capacity);
            gridNext = new Int32Array(capacity);
        }
        gridColumns = Math.max(1, Math.ceil(size.width / GRID_CELL) + 1);
        gridLines = Math.max(1, Math.ceil(size.height / GRID_CELL) + 1);
        if (gridHead.length !== gridColumns * gridLines) gridHead = new Int32Array(gridColumns * gridLines);
        gridHead.fill(-1);
        hitCount = 0;
    }
    function addHit(index, x, y) {
        const slot = hitCount;
        hitIndex[slot] = index;
        hitX[slot] = x;
        hitY[slot] = y;
        const column = Math.floor(x / GRID_CELL);
        const line = Math.floor(y / GRID_CELL);
        if (column >= 0 && column < gridColumns && line >= 0 && line < gridLines) {
            const cell = line * gridColumns + column;
            gridNext[slot] = gridHead[cell];
            gridHead[cell] = slot;
        } else {
            gridNext[slot] = -1;       // 画在画面外一点的节点：不进格子，指针也够不着
        }
        hitCount = slot + 1;
    }
    /** 指针周围 limit 像素以内的节点逐个交给 visit(槽位, 距离的平方)。 */
    function eachHitNear(x, y, limit, visit) {
        if (!hitCount) return;
        const reach = Math.ceil(limit / GRID_CELL);
        const column = Math.floor(x / GRID_CELL);
        const line = Math.floor(y / GRID_CELL);
        const limitSquared = limit * limit;
        for (let gy = Math.max(0, line - reach); gy <= Math.min(gridLines - 1, line + reach); gy++) {
            for (let gx = Math.max(0, column - reach); gx <= Math.min(gridColumns - 1, column + reach); gx++) {
                for (let k = gridHead[gy * gridColumns + gx]; k !== -1; k = gridNext[k]) {
                    const d = (hitX[k] - x) ** 2 + (hitY[k] - y) ** 2;
                    if (d <= limitSquared) visit(k, d);
                }
            }
        }
    }
    // 这一帧底图上已经标了名称的节点：指针指到它们时只套圈，不再叠一遍名称。
    const named = new Set();
    let requestToken = 0;

    const field = () => state.fields[state.kind];
    const query = () => state.query[state.kind];
    /** 场、节点详情、查询这三种请求按当前范围取：不画思维簇时带上 scope=diary。不认识这个参数的旧后端照常返回全部节点。 */
    const scoped = route => (state.clusters ? route : `${route}${route.includes('?') ? '&' : '?'}scope=diary`);
    const in3D = () => !replay && state.view === 'panorama' && state.dimension === '3d';
    const inExplore = () => in3D() && state.submode3D === 'explore';
    const focusedGroup = () => (in3D() ? state.focus3D : state.focus)[state.kind] ?? null;
    const focusedSector = () => (inExplore() ? state.focusSector3D[state.kind] ?? null : null);
    const hasNode = (f, i, id) => Number.isInteger(i) && i >= 0 && i < f.count && f.ids[i] != null
        && (id === undefined || String(f.ids[i]) === String(id));
    const loadingFields = new Map();
    let statusLoaded = false, fieldError = '', queryError = '', querying = null;
    let module3D, loading3D, atlas3D, command3D, links3D;
    let fallback = '';
    let prewarmTimer = 0;
    const prewarmedFields = new WeakSet();

    function cancelPrewarm() {
        if (!prewarmTimer) return;
        if (typeof win.cancelIdleCallback === 'function' && prewarmTimer.idle) win.cancelIdleCallback(prewarmTimer.id);
        else win.clearTimeout(prewarmTimer.id);
        prewarmTimer = 0;
    }

    function preload3DModule() {
        if (disposed || module3D || loading3D) return;
        loading3D = import('./atlas-3d.mjs').then(mod => {
            if (disposed) return;
            module3D = mod;
            if (in3D()) { renderSide(); schedule(); }
        }, error => {
            loading3D = null;
            if (in3D()) fail3D(error);
        });
    }

    function scheduleExplorePrewarm(f) {
        if (disposed || !in3D() || state.submode3D === 'explore' || !f?.count || !atlas3D || prewarmedFields.has(f)) return;
        cancelPrewarm();
        const run = () => {
            prewarmTimer = 0;
            if (disposed || !in3D() || !atlas3D || field() !== f || prewarmedFields.has(f)) return;
            prewarmedFields.add(f);
            try { atlas3D.prewarm(f, 'explore', color); } catch (_) {}
        };
        if (typeof win.requestIdleCallback === 'function') {
            prewarmTimer = { idle: true, id: win.requestIdleCallback(run, { timeout: 220 }) };
        } else {
            prewarmTimer = { idle: false, id: win.setTimeout(run, 120) };
        }
    }
    let last3DMeta = { kind: 'tag', submode: 'science', lod: 0, zoom: 1, history: 0 };
    let slowDetailTimer = 0;
    let slowDetailNotice = false;
    let transientNotice = '';
    let transientTimer = 0;
    let nextDrawOptions = null;

    function isReducedMotion() {
        return still || win.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
    }

    function flashNotice(text, ms = 2600) {
        transientNotice = text || '';
        win.clearTimeout(transientTimer);
        if (transientNotice && ms > 0) {
            transientTimer = win.setTimeout(() => {
                transientNotice = '';
                renderNav3D();
            }, ms);
        }
        renderNav3D();
    }

    function clearSlowTimer() {
        if (slowDetailTimer) { win.clearTimeout(slowDetailTimer); slowDetailTimer = 0; }
        if (slowDetailNotice) {
            slowDetailNotice = false;
            renderNav3D();
        }
    }

    // ---------- 3D 候选透镜（严禁在确认前改写 state.selected 或请求详情） ----------
    function lensFilteredIndices(lens = state.lens) {
        if (!lens || lens.type !== 'nodes') return [];
        const f = field();
        if (!f || lens.fieldRef !== f || lens.kind !== state.kind) return [];
        const q = (lens.filter || '').trim().toLowerCase();
        if (!q) return lens.indices;
        return lens.indices.filter(i => {
            const label = String(f.labels?.[i] || '').toLowerCase();
            const idStr = String(f.ids?.[i] ?? '').toLowerCase();
            return label.includes(q) || idStr.includes(q);
        });
    }

    function lensPageSlice(lens = state.lens) {
        const filtered = lensFilteredIndices(lens);
        const totalPages = Math.max(1, Math.ceil(filtered.length / LENS_PAGE_SIZE));
        if (lens) lens.page = Math.max(0, Math.min(lens.page, totalPages - 1));
        const start = (lens?.page || 0) * LENS_PAGE_SIZE;
        return {
            filtered,
            totalPages,
            page: lens?.page || 0,
            slice: filtered.slice(start, start + LENS_PAGE_SIZE),
        };
    }

    function lensHudPayload() {
        const lens = state.lens;
        const f = field();
        if (!lens || lens.type !== 'nodes' || !f || lens.fieldRef !== f || lens.kind !== state.kind) return null;
        const { filtered, totalPages, page, slice } = lensPageSlice(lens);
        return {
            anchor: lens.anchor,
            page,
            totalPages,
            filteredTotal: filtered.length,
            hoverIndex: lens.hoverIndex,
            items: slice.map(index => ({ index, id: f.ids[index], label: f.labels?.[index] || String(f.ids[index]) })),
        };
    }

    function closeLens(redraw = true) {
        if (!state.lens) return false;
        state.lens = null;
        if (redraw) {
            renderNav3D();
            renderSide();
            schedule();
        }
        return true;
    }

    function openNodeLens(snapshot, indices, total, tight, anchor) {
        state.lens = {
            type: 'nodes',
            kind: state.kind,
            fieldRef: snapshot,
            generation: state.fieldGen[state.kind],
            anchor,
            indices: indices.slice(),
            total,
            tight,
            page: 0,
            filter: '',
            hoverIndex: null,
        };
        renderNav3D();
        renderSide();
        schedule();
    }

    function openGalaxyLens(snapshot, galaxies, anchor) {
        state.lens = {
            type: 'galaxies',
            kind: state.kind,
            fieldRef: snapshot,
            generation: state.fieldGen[state.kind],
            anchor,
            galaxies: galaxies.slice(),
        };
        renderNav3D();
        renderSide();
        schedule();
    }

    function turnLensPage(delta) {
        const lens = state.lens;
        if (!lens || lens.type !== 'nodes') return;
        const { totalPages } = lensPageSlice(lens);
        const next = Math.max(0, Math.min(totalPages - 1, lens.page + delta));
        if (next === lens.page) return;
        lens.page = next;
        lens.hoverIndex = null;
        updateLensListDOM();
        schedule();
    }

    function confirmLensNode(index) {
        const lens = state.lens;
        const f = field();
        if (!lens || lens.type !== 'nodes' || !f || lens.fieldRef !== f || !hasNode(f, index)) return;
        const id = f.ids[index];
        closeLens(false);
        select(state.kind, { index, id }, { center: true });
    }

    function historyMeta() {
        return {
            focus: state.focus3D[state.kind] ?? null,
            sector: state.focusSector3D[state.kind] ?? null,
        };
    }

    function enterGalaxy3D(groupIndex, { recordHistory = true } = {}) {
        const f = field();
        if (!f?.count || !in3D()) return;
        const prevMeta = historyMeta();
        closeLens(false);
        state.focus3D[state.kind] = groupIndex;
        state.focusSector3D[state.kind] = null;
        command3D = { group: groupIndex, recordHistory, historyMeta: prevMeta };
        renderNav3D();
        renderSide();
        schedule();
    }

    function enterSector3D(groupIndex, sectorIndex, { recordHistory = true } = {}) {
        const f = field();
        if (!f?.count || !inExplore()) return;
        const prevMeta = historyMeta();
        closeLens(false);
        state.focus3D[state.kind] = groupIndex;
        state.focusSector3D[state.kind] = sectorIndex;
        command3D = { group: groupIndex, sector: sectorIndex, recordHistory, historyMeta: prevMeta };
        renderNav3D();
        renderSide();
        schedule();
    }

    function goHome3D({ recordHistory = true } = {}) {
        if (!in3D()) return;
        const prevMeta = historyMeta();
        closeLens(false);
        state.focus3D[state.kind] = null;
        state.focusSector3D[state.kind] = null;
        command3D = { reset: true, recordHistory, historyMeta: prevMeta };
        renderNav3D();
        renderSide();
        schedule();
    }

    function goBack3D() {
        if (!in3D()) return false;
        if (closeLens(true)) return true;
        const f = field();
        if (f && atlas3D) {
            const popped = atlas3D.popHistory(f, state.submode3D, { reducedMotion: isReducedMotion() });
            if (popped) {
                if (popped.meta) {
                    state.focus3D[state.kind] = popped.meta.focus ?? null;
                    state.focusSector3D[state.kind] = popped.meta.sector ?? null;
                }
                renderNav3D();
                renderSide();
                schedule();
                return true;
            }
        }
        if (state.focusSector3D[state.kind] != null) {
            enterGalaxy3D(state.focus3D[state.kind], { recordHistory: false });
            return true;
        }
        if (state.focus3D[state.kind] != null) {
            goHome3D({ recordHistory: false });
            return true;
        }
        return false;
    }

    async function crossJump(targetKind, item) {
        const f = field();
        const originSel = state.selected;
        const originSnap = in3D() && f && atlas3D ? atlas3D.getCameraSnapshot(f, state.submode3D) : null;
        if (originSel && originSel.kind === state.kind) {
            const originLabel = state.detail?.name
                || (originSel.index != null ? f?.labels?.[originSel.index] : null)
                || String(originSel.id);
            state.crossOrigin = {
                fromKind: state.kind,
                fromSubmode: state.submode3D,
                fromSelected: { id: originSel.id, index: originSel.index, label: originLabel },
                fromFocus: state.focus3D[state.kind] ?? null,
                fromSector: state.focusSector3D[state.kind] ?? null,
                fromCamera: originSnap,
                fromFieldRef: f,
            };
        }
        await select(targetKind, { index: item.index, id: item.id }, { center: true });
    }

    async function returnCrossOrigin() {
        const origin = state.crossOrigin;
        if (!origin) return;
        state.crossOrigin = null;
        const { fromKind, fromSubmode, fromSelected, fromFocus, fromSector, fromCamera, fromFieldRef } = origin;
        if (state.dimension === '3d' && fromSubmode && state.submode3D !== fromSubmode) {
            state.submode3D = fromSubmode;
        }
        await switchKind(fromKind, false, { keepCrossOrigin: true });
        if (disposed || state.kind !== fromKind) return;
        const f = field();
        const sameSnapshot = f && f === fromFieldRef;
        if (sameSnapshot) {
            state.focus3D[fromKind] = fromFocus;
            state.focusSector3D[fromKind] = fromSector;
            if (in3D() && fromCamera) {
                command3D = { restore: fromCamera, animate: true };
            }
            if (fromSelected) {
                await select(fromKind, { index: fromSelected.index, id: fromSelected.id }, { center: false, keepCrossOrigin: true });
            }
        } else if (f && fromSelected) {
            const resolved = f.ids ? f.ids.findIndex(id => String(id) === String(fromSelected.id)) : -1;
            flashNotice('原场快照已更新，已按节点 ID 重新定位。');
            await select(fromKind, { index: resolved >= 0 ? resolved : null, id: fromSelected.id }, { center: resolved >= 0, keepCrossOrigin: true });
        }
        renderHead();
        renderNav3D();
        renderSide();
        schedule();
    }

    function showMessage(text) {
        if (message.textContent !== (text || '')) message.textContent = text || '';
        if (message.hidden !== !text) message.hidden = !text;
    }

    function segment(host, items, current, pick) {
        host.replaceChildren(...items.map(([value, label, disabled]) => {
            const button = el(doc, 'button', '', label);
            button.type = 'button';
            button.setAttribute('aria-pressed', String(value === current));
            if (disabled) button.disabled = true;
            button.addEventListener('click', () => pick(value));
            return button;
        }));
    }

    let lastCrumbsKey = '';

    function updateNav3DReadout() {
        const zoomText = `${last3DMeta.zoom.toFixed(last3DMeta.zoom >= 10 ? 1 : 2)}×`;
        if (zoomOutput.textContent !== zoomText) zoomOutput.textContent = zoomText;
        const nextRangeVal = String(Math.round(100 * Math.log2(Math.max(0.6, Math.min(80, last3DMeta.zoom)))));
        if (zoomRange.value !== nextRangeVal && doc.activeElement !== zoomRange) zoomRange.value = nextRangeVal;
        const lodLabel = inExplore() ? ['星系', '航区', '单星'][last3DMeta.lod] || '单星' : '12 圈螺旋';
        const parts = [`${lodLabel} · ${zoomText}`];
        if (slowDetailNotice) parts.push('读取关系中…');
        else if (transientNotice) parts.push(transientNotice);
        const statusText = parts.join(' · ');
        if (navStatus.textContent !== statusText) navStatus.textContent = statusText;
    }

    function renderNav3D() {
        const show = in3D() && Boolean(field()?.count);
        nav3D.hidden = !show;
        bottom3D.hidden = !show;
        stage.dataset.explore = show && inExplore() ? 'true' : 'false';
        if (!show) {
            lastCrumbsKey = '';
            return;
        }
        legend3D.hidden = !inExplore();
        const f = field();
        const canBack = Boolean(state.lens || last3DMeta.history > 0 || focusedSector() != null || focusedGroup() != null);
        const gIdx = focusedGroup();
        const sIdx = focusedSector();
        const cross = state.crossOrigin && state.crossOrigin.fromKind !== state.kind ? state.crossOrigin : null;
        const crumbsKey = `${state.kind}|${state.submode3D}|${canBack ? 1 : 0}|${gIdx ?? ''}|${sIdx ?? ''}|${cross ? `${cross.fromKind}:${cross.fromSelected.id}:${cross.fromSelected.label}` : ''}`;

        // 仅在面包屑结构或状态真正改变时才重建按钮，避免飞行 120Hz 每帧重建 DOM 吞掉点击事件
        if (crumbsKey !== lastCrumbsKey) {
            lastCrumbsKey = crumbsKey;
            const backBtn = el(doc, 'button', 'wa-3d-nav-btn', '↶ 返回');
            backBtn.type = 'button';
            backBtn.title = '返回上一视角 (Esc)';
            backBtn.disabled = !canBack;
            backBtn.addEventListener('click', () => goBack3D());

            const homeBtn = el(doc, 'button', 'wa-3d-nav-btn', '全景');
            homeBtn.type = 'button';
            homeBtn.title = '回到全景 (Home)';
            homeBtn.addEventListener('click', () => goHome3D());

            const items = [backBtn, el(doc, 'span', 'wa-3d-sep', '·'), homeBtn];
            if (gIdx != null) {
                const gLabel = gIdx >= 0 && f.groups?.[gIdx] ? (f.groups[gIdx].label || `话题团 ${gIdx + 1}`) : '未分组';
                items.push(el(doc, 'span', 'wa-3d-sep', '›'));
                const gBtn = el(doc, 'button', 'wa-3d-nav-btn', gLabel);
                gBtn.type = 'button';
                gBtn.addEventListener('click', () => enterGalaxy3D(gIdx));
                items.push(gBtn);
                if (inExplore() && sIdx != null) {
                    items.push(el(doc, 'span', 'wa-3d-sep', '›'));
                    const sBtn = el(doc, 'button', 'wa-3d-nav-btn', `${String(sIdx + 1).padStart(2, '0')} 区`);
                    sBtn.type = 'button';
                    sBtn.addEventListener('click', () => enterSector3D(gIdx, sIdx));
                    items.push(sBtn);
                }
            }
            if (cross) {
                items.push(el(doc, 'span', 'wa-3d-sep', '|'));
                const crossBtn = el(doc, 'button', 'wa-3d-nav-btn wa-3d-cross',
                    `↶ 返回${KIND_NAME[cross.fromKind]} · ${cross.fromSelected.label}`);
                crossBtn.type = 'button';
                crossBtn.addEventListener('click', () => returnCrossOrigin());
                items.push(crossBtn);
            }
            navCrumbs.replaceChildren(...items);
        }

        updateNav3DReadout();
    }

    function renderHead() {
        // 回放开着的时候点切换按钮：先退出回放（onBrowseField），再照常切换。
        segment(kindSeg, [['tag', 'Tag 场'], ['chunk', 'Chunk 场']], state.kind, value => { options.onBrowseField?.(); switchKind(value); });
        segment(viewSeg, [['panorama', '全景'], ['query', '查询']], state.view, value => { options.onBrowseField?.(); switchView(value); });
        dimensionSeg.hidden = Boolean(replay) || state.view !== 'panorama';
        segment(dimensionSeg, [['2d', '二维'], ['3d', '三维']], state.dimension, value => { options.onBrowseField?.(); switchDimension(value); });
        // 仅当用户指针移到“三维”按钮准备点击时提前预加载模块，保持纯 2D 零加载红线，同时把点三维的 30ms+ 模块加载藏在人类点击前摇内
        const btn3D = dimensionSeg.children[1];
        if (btn3D && !module3D) {
            btn3D.addEventListener('pointerenter', preload3DModule, { once: true });
            btn3D.addEventListener('focus', preload3DModule, { once: true });
        }
        submodeSeg.hidden = !in3D();
        segment(submodeSeg, [['science', '科学'], ['explore', '探索']], state.submode3D, value => { options.onBrowseField?.(); switchSubmode(value); });
        const btnExplore = submodeSeg.children[1];
        if (btnExplore && in3D() && state.submode3D === 'science') {
            btnExplore.addEventListener('pointerenter', () => {
                const f = field();
                if (f && atlas3D && !prewarmedFields.has(f)) {
                    prewarmedFields.add(f);
                    try { atlas3D.prewarm(f, 'explore', color); } catch (_) {}
                }
            }, { once: true });
        }
        canvas.hidden = hoverCanvas.hidden = in3D();
        if (in3D() || state.view === 'query') mini.hidden = true;
        plateMark.textContent = state.view === 'query' ? PLATE.query : PLATE[state.kind];
        if (inExplore()) {
            plateNote.textContent = 'Mnemosyne 星空探索 · 星系为话题团、航区为角序切片；点间展示距离不代表语义距离。';
        } else if (in3D()) {
            plateNote.textContent = '训练快照 · 保留原始半径，按 12 圈螺旋排布。点间直线距离不是测地距离。';
        } else if (state.view === 'query') {
            plateNote.textContent = query()?.metricMode
                ? '查询的黎曼保角截面：横向为真实夹角，纵向依快照度规展开。虚线是到查询的等距线；屏幕上两点的直线距离不是它们的测地距离。'
                : NOTE.query;
        } else {
            plateNote.textContent = fallback || (focusedGroup() != null
                ? '展开只改变各团占用的圆弧，节点半径不变。' : NOTE.panorama);
        }
        renderNav3D();
    }

    // 更换场或投影时立即撤掉旧命中区，不能让下一帧前的点击落在上一张图上。
    function leaveProjection() {
        querying = null;
        queryError = '';
        command3D = null;
        state.lens = null;
        drag = miniDrag = hover = hoverGroup = null;
        groupBoxes = [];
        hitCount = 0;
        mini.hidden = true;
        nav3D.hidden = true;
        bottom3D.hidden = true;
        stage.dataset.explore = 'false';
        atlas3D?.cancelFlight?.();
        atlas3D?.hide();
    }

    function switchDimension(value) {
        if (value === state.dimension || state.view !== 'panorama') return;
        leaveProjection();
        fallback = '';
        state.dimension = value;
        renderHead();
        renderSide();
        schedule();
    }

    function switchSubmode(value) {
        if (value === state.submode3D || !in3D()) return;
        closeLens(false);
        atlas3D?.cancelFlight?.();
        command3D = null;
        state.submode3D = value;
        if (value !== 'explore') state.focusSector3D[state.kind] = null;
        // 切换子模式时干净切换视图，若已有选中节点则在目标模式居中聚焦，不做伪造“记忆搬家”的坐标插值。
        if (state.selected?.kind === state.kind && !state.selected.outside && state.selected.index != null) {
            command3D = { index: state.selected.index, recordHistory: false };
        }
        renderHead();
        renderSide();
        schedule();
    }

    function fail3D(error) {
        if (disposed) return;
        console.warn('[WarpedFieldAtlas] 三维渲染不可用', error);
        cancelPrewarm();
        atlas3D?.dispose();
        atlas3D = command3D = links3D = null;
        state.focus3D = {};
        state.focusSector3D = {};
        state.lens = null;
        nav3D.hidden = true;
        bottom3D.hidden = true;
        stage.dataset.explore = 'false';
        if (state.dimension !== '3d') return;
        state.dimension = '2d';
        fallback = '三维暂不可用，已回到二维。可重新点“三维”重试。';
        renderHead();
        renderSide();
        schedule();
    }

    function draw3D(f) {
        if (!module3D) {
            showMessage('正在载入三维全景');
            preload3DModule();
            return;
        }
        try {
            atlas3D ??= module3D.createAtlas3D(stage, {
                reach: NEAR, schedule, onError: fail3D,
                onPick(snapshot, { indices, total, tight, x, y }) {
                    if (disposed || !in3D() || snapshot !== field()) return;
                    // 点击分流：命中 0 无动作；命中 1 直接确认；命中 >=2 立即打开候选透镜，确认前严禁选中或请求详情。
                    if (!total) return;
                    if (total === 1) {
                        closeLens(false);
                        select(state.kind, { index: indices[0], id: snapshot.ids[indices[0]] }, { center: false });
                        return;
                    }
                    openNodeLens(snapshot, indices, total, tight, { x, y });
                },
                onNodeConfirm(snapshot, index) {
                    if (disposed || !in3D() || snapshot !== field() || !hasNode(snapshot, index)) return;
                    closeLens(false);
                    select(state.kind, { index, id: snapshot.ids[index] }, { center: true });
                },
                onGalaxyPick(snapshot, groupIndex) {
                    if (disposed || !inExplore() || snapshot !== field()) return;
                    enterGalaxy3D(groupIndex);
                },
                onGalaxyAmbiguous(snapshot, galaxies, anchor) {
                    if (disposed || !inExplore() || snapshot !== field()) return;
                    openGalaxyLens(snapshot, galaxies, anchor);
                },
                onSectorPick(snapshot, groupIndex, sectorIndex) {
                    if (disposed || !inExplore() || snapshot !== field()) return;
                    enterSector3D(groupIndex, sectorIndex);
                },
                onCameraInterrupt() {
                    closeLens(true);
                },
                onLensHover(index) {
                    if (!state.lens || state.lens.type !== 'nodes') return;
                    if (state.lens.hoverIndex === index) return;
                    state.lens.hoverIndex = index;
                    updateLensHighlightDOM();
                    schedule();
                },
                onLensSelect(item) {
                    confirmLensNode(item.index);
                },
                onLensClose() {
                    closeLens(true);
                },
            });
            if (links3D?.detail !== state.detail || links3D?.mode !== state.lines || links3D?.showAll !== state.showAllRiver) {
                const res = activeLinks(f, { for3D: true });
                links3D = { detail: state.detail, mode: state.lines, showAll: state.showAllRiver, links: res.links, total: res.total };
            }
            const picked = state.selected?.kind === state.kind && state.selected.fieldRef === f ? state.selected.index : null;
            const drawOpts = nextDrawOptions;
            nextDrawOptions = null;
            const result = atlas3D.draw(f, {
                size,
                color,
                fontBody,
                submode: state.submode3D,
                picked,
                focus: focusedGroup(),
                focusSector: focusedSector(),
                command: command3D,
                links: links3D.links,
                river: state.kind === 'tag' && state.lines === 'river',
                preview: relationPreview,
                lens: lensHudPayload(),
                reducedMotion: isReducedMotion(),
                historyMeta: historyMeta(),
                settleFlight: Boolean(drawOpts?.settleFlight),
                now: drawOpts?.now,
            });
            command3D = null;
            const prevMeta = last3DMeta;
            let focusRelaxed = false;
            if (inExplore() && !result.flying && prevMeta.kind === state.kind && prevMeta.submode === state.submode3D && result.lod < prevMeta.lod) {
                if (result.lod < 2 && state.focusSector3D[state.kind] != null) {
                    state.focusSector3D[state.kind] = null;
                    focusRelaxed = true;
                }
                if (result.lod === 0 && state.focus3D[state.kind] != null) {
                    state.focus3D[state.kind] = null;
                    focusRelaxed = true;
                }
            }
            const metaChanged = focusRelaxed
                || prevMeta.kind !== state.kind
                || prevMeta.submode !== state.submode3D
                || result.lod !== prevMeta.lod
                || Math.abs(result.zoom - prevMeta.zoom) > 0.01
                || result.history !== prevMeta.history;
            last3DMeta = { kind: state.kind, submode: state.submode3D, lod: result.lod, zoom: result.zoom, history: result.history };
            if (metaChanged) renderNav3D();
            if (focusRelaxed) { renderSide(); schedule(); }
            if (!result.count) showMessage('当前快照没有可绘制的三维节点。');
            else if (picked != null && !atlas3D.positionOf(picked)) showMessage('这个节点缺少三维坐标。');
            if (result.flying) schedule();
            else if (state.submode3D === 'science' && !prewarmedFields.has(f)) scheduleExplorePrewarm(f);
        } catch (error) {
            fail3D(error);
        }
    }

    // ---------- 取数 ----------
    function loadField(kind) {
        if (state.fields[kind]) return state.fields[kind];
        const fields = state.fields;
        const existing = loadingFields.get(kind);
        if (existing && existing.fields === fields) return existing.promise;
        const entry = { fields, promise: null };
        entry.promise = readField(kind, fields).finally(() => {
            if (loadingFields.get(kind) === entry) loadingFields.delete(kind);
        });
        loadingFields.set(kind, entry);
        return entry.promise;
    }
    async function readField(kind, fields) {
        const data = await source.get(scoped(`/field/${kind}`));
        if (disposed) return;
        // 读取途中换了范围（setClusters 换掉了整张表）：这一份作废，按新范围重读。
        if (fields !== state.fields) return loadField(kind);
        if (!Number.isInteger(data?.count) || data.count < 0) throw new Error('场快照缺少有效节点数。');
        if (!data.count) {
            state.fieldGen[kind] = (state.fieldGen[kind] || 0) + 1;
            state.fields[kind] = data;
            return data;
        }
        data.maxQuantile = 1;
        data.bins = [0, 0, 0, 0, 0, 0];
        data.radius.forEach(r => { data.bins[Math.min(5, Math.max(0, Math.floor((r - 0.35) / 0.05 + 1e-9)))]++; });
        data.entries = data.flags.reduce((n, f) => n + (f & FLAG_ENTRY ? 1 : 0), 0);
        data.directions = data.flags.reduce((n, f) => n + (f & FLAG_DIRECTION ? 1 : 0), 0);
        data.shells = data.flags.reduce((n, f) => n + (f & FLAG_SHELL ? 1 : 0), 0);
        // shown 是现在画出来的角度：平时等于排布给的角度，展开话题团时不同。arcs 是各话题团的弧在图上的起止角。
        data.shown = new Float32Array(data.angle);
        data.arcs = data.groups.map(g => [g.start, g.end]);
        if (kind === 'chunk' && Array.isArray(data.diaries) && data.diaries.length === data.count) {
            data.directories = new Map();
            data.diaries.forEach((diary, index) => {
                if (!data.directories.has(diary)) data.directories.set(diary, []);
                data.directories.get(diary).push(index);
            });
        }
        // 每个节点在图上的位置（半径 × 方向）算好存着，画的时候不再逐个算三角函数。
        data.wx = new Float32Array(data.count);
        data.wy = new Float32Array(data.count);
        place(data);
        // 标名称时里圈优先：先按半径排好，画的时候顺着取。
        const byRadius = new Uint32Array(data.count);
        for (let i = 0; i < data.count; i++) byRadius[i] = i;
        byRadius.sort((a, b) => data.radius[a] - data.radius[b]);
        data.byRadius = byRadius;
        data.labelWidth = new Float32Array(data.count);
        if (replay) data.replayIndices = new Map(data.ids.map((id, index) => [id, index]));
        state.fieldGen[kind] = (state.fieldGen[kind] || 0) + 1;
        state.fields[kind] = data;
        if (state.lens?.kind === kind) state.lens = null;
        return data;
    }

    // ---------- 展开话题团 ----------
    function place(f) {
        for (let i = 0; i < f.count; i++) {
            f.wx[i] = f.radius[i] * Math.sin(f.shown[i]);
            f.wy[i] = -f.radius[i] * Math.cos(f.shown[i]);
        }
        f.version = (f.version || 0) + 1;
    }

    /** group 为 null 是收起。镜头回到整圈，节点在 MOTION_MS 里移到新位置。 */
    function setFocus(group) {
        const f = field();
        if (!f?.count) return;
        const kind = state.kind;
        const next = group == null || !f.groups[group] ? null : group;
        if (focusedGroup() === next) return;
        if (in3D()) {
            if (next == null) {
                goHome3D();
            } else {
                enterGalaxy3D(next);
            }
            return;
        }
        state.focus[kind] = next;
        const map = focusMap(next == null ? null : f.groups[next], f.count);
        const cam = camera();
        f.motion = {
            from: f.shown, to: Float32Array.from(f.angle, a => map(a)), buffer: new Float32Array(f.count),
            arcsFrom: f.arcs, arcsTo: f.groups.map(g => [map(g.start), map(g.end)]),
            camFrom: { scale: cam.scale, x: cam.x, y: cam.y }, camTo: fitCamera(),
            start: still ? -1e9 : win.performance.now(),
        };
        hoverGroup = null;
        renderHead();
        renderSide();
        schedule();
    }
    const toggleFocus = group => setFocus(focusedGroup() === group ? null : group);

    function stepMotion(f) {
        const m = f.motion;
        if (!m) return;
        const t = Math.min(1, (win.performance.now() - m.start) / MOTION_MS);
        const ease = 1 - (1 - t) ** 3;
        if (t >= 1) {
            f.shown = m.to;
            f.arcs = m.arcsTo;
            f.motion = null;
            if (m.camTo) state.camera[state.kind] = m.camTo;
        } else {
            const out = m.buffer;
            for (let i = 0; i < f.count; i++) out[i] = m.from[i] + (m.to[i] - m.from[i]) * ease;
            f.shown = out;
            f.arcs = m.arcsFrom.map((arc, g) => [arc[0] + (m.arcsTo[g][0] - arc[0]) * ease, arc[1] + (m.arcsTo[g][1] - arc[1]) * ease]);
            if (m.camTo) {
                const cam = camera();
                cam.scale = m.camFrom.scale * (m.camTo.scale / m.camFrom.scale) ** ease;
                cam.x = m.camFrom.x + (m.camTo.x - m.camFrom.x) * ease;
                cam.y = m.camFrom.y + (m.camTo.y - m.camFrom.y) * ease;
            }
            schedule();
        }
        place(f);
    }
    /** 人动了镜头：展开动画里那一段回到整圈的镜头移动就此作罢，节点照旧移完。 */
    function ownCamera() {
        const f = field();
        if (f?.motion) f.motion.camTo = null;
        const cam = camera();
        // 回放里人第一次动镜头：告诉播放器，它会给出“回到自动镜头”。
        if (replay && !cam.touched) replay.steered?.();
        cam.touched = true;
        return cam;
    }

    async function start() {
        renderHead();
        try {
            const status = await source.get('/status');
            if (disposed) return;
            state.available = status.fields || {};
            state.messages = status.messages?.available === true;
        } catch (error) {
            if (disposed) return;
            fieldError = error.message;
            schedule();
            return;
        } finally {
            statusLoaded = true;
        }
        if (!replay && !state.available.tag?.available && state.available.chunk?.available) state.kind = 'chunk';
        // 自动进入只读已确认可用的场；没有状态条目时仍允许用户手动选场重试。
        if (!state.available[state.kind]) {
            fieldError = '这个知识库还没有双曲场文件。';
            schedule();
            return;
        }
        await switchKind(state.kind, true);
    }

    async function switchKind(kind, keepRequest = false, { keepCrossOrigin = false } = {}) {
        if (disposed || (kind === state.kind && field())) return;
        leaveProjection();
        clearSlowTimer();
        if (!keepRequest) {
            rememberSelection();
            requestToken++;
        }
        if (!keepCrossOrigin && state.crossOrigin && state.crossOrigin.fromKind === kind) {
            state.crossOrigin = null;
        }
        state.kind = kind;
        state.directory = null;
        if (!keepRequest) {
            holdSelection = null;
            state.selected = state.detail = state.nearby = state.lens = null;
        } else {
            state.lens = null;
        }
        state.showAllRiver = false;
        matches = [];
        searchList.hidden = true;
        searchInput.value = '';
        if (statusLoaded) fieldError = '';
        renderHead();
        renderSide();
        schedule();
        if (!statusLoaded || field()) return;
        if (state.available[kind] && !state.available[kind].available) {
            fieldError = state.available[kind]?.reason || '这个知识库还没有双曲场文件。';
            return;
        }
        try {
            await loadField(kind);
        } catch (error) {
            if (disposed || state.kind !== kind) return;
            fieldError = error.message;
        }
        if (disposed || state.kind !== kind) return;
        renderHead();
        renderSide();
        if (doc.activeElement === searchInput) renderSearch();
        schedule();
    }

    /** 画不画只属于思维簇的节点。两种范围的节点和排布都不同，所以两个场都按新范围重新读取，选择、查询和展开一并作废，回到全景。 */
    async function setClusters(shown) {
        if (shown === state.clusters) return;
        leaveProjection();
        clearSlowTimer();
        rememberSelection();
        requestToken++;
        holdSelection = null;
        hover = null;
        hoverGroup = null;
        links3D = null;
        fieldError = '';
        Object.assign(state, {
            clusters: shown, view: 'panorama', directory: null, fields: {}, query: {}, focus: {}, focus3D: {}, focusSector3D: {},
            window: {}, selected: null, detail: null, nearby: null, lens: null, crossOrigin: null, showAllRiver: false,
        });
        searchList.hidden = true;
        searchInput.value = '';
        matches = [];
        renderHead();
        try {
            await loadField(state.kind);
        } catch (error) {
            fieldError = error.message;
            showMessage(error.message);
        }
        renderHead();
        renderSide();
        schedule();
    }

    function switchView(view) {
        leaveProjection();
        state.directory = null;
        state.view = view;
        renderHead();
        renderSide();
        schedule();
        if (view === 'query' && !query() && state.selected?.kind === state.kind && !state.selected.outside) {
            runQuery(state.selected.id);
        }
    }

    /** nearby：2D 上一次在图上点出来的附近节点；keepNearby：从候选表挑的，表留着。 */
    // 2D 详情还没取回来的这段时间，图和右侧栏继续显示上一次已经画出来的选择（可以是“没有选中”），
    // 等详情到了一次换过去，中间不闪“正在读取”，也不闪一下没有连线的画面。
    let holdSelection = null;
    const shownSelection = () => (holdSelection ? holdSelection.selected : state.selected);

    // 每个场各记最近离开的几个节点：改选别的节点、点空白取消选择或者换场以后，右侧栏顶上有一行可以回到上一个。
    const recent = { tag: [], chunk: [] };
    function rememberSelection() {
        const s = state.selected;
        if (!s) return;
        const f = state.fields[s.kind];
        const label = f?.labels[s.index] ?? state.detail?.name ?? f?.outside?.find(row => row.id === s.id)?.name ?? `${KIND_NAME[s.kind]} #${s.id}`;
        recent[s.kind] = [{ id: s.id, label }, ...recent[s.kind].filter(row => row.id !== s.id)].slice(0, 12);
    }
    /** 回到上一个节点：只在它不在画面里时移动镜头或夹角范围，不改倍率，也不发起查询。 */
    function restorePrevious() {
        const kind = state.kind;
        const f = field();
        const previous = f ? recent[kind].shift() : null;
        if (!previous) return;
        const i = f.ids.indexOf(previous.id);
        if (i >= 0 && state.view === 'panorama' && !in3D()) {
            const cam = camera();
            const x = cam.x + f.wx[i] * cam.scale;
            const y = cam.y + f.wy[i] * cam.scale;
            if (x < 0 || x > size.width || y < 0 || y > size.height) centerOn(i);
        } else if (i >= 0 && state.view === 'query' && query()) {
            const theta = query().theta[i];
            const [left, right] = queryWindow();
            if (Number.isFinite(theta) && (theta < left || theta > right)) {
                const span = right - left;
                const from = Math.max(0, Math.min(180 - span, theta - span / 2));
                state.window[kind] = [from, from + span];
            }
        }
        select(kind, { id: previous.id, index: i < 0 ? null : i }, { restoring: true, center: in3D() && i >= 0 });
    }

    function returnToPanorama(index) {
        switchView('panorama');
        if (index != null && hasNode(field(), index)) reveal(index, true);
    }

    function selectNearby(f, indices, total) {
        const nearby = total > 1 ? { kind: state.kind, indices: indices.slice(0, 12), total } : null;
        select(state.kind, { index: indices[0], id: f.ids[indices[0]] }, { nearby });
    }

    async function select(kind, target, { center = false, nearby = null, keepNearby = false, keepCrossOrigin = false, restoring = false } = {}) {
        if (disposed) return;
        const mine = ++requestToken;
        clearSlowTimer();
        state.directory = null;
        const previous = shownSelection();
        const keepDetail = previous?.kind === kind && Boolean(state.detail) && !state.detail.failed;
        if (!restoring && (state.selected?.id !== target.id || state.selected?.kind !== kind)) rememberSelection();
        if (!statusLoaded) await startup;
        if (disposed || mine !== requestToken) return;
        if (kind !== state.kind || !field()) await switchKind(kind, true, { keepCrossOrigin });
        if (disposed || mine !== requestToken || state.kind !== kind) return;
        const f = field();
        if (!f) return;
        const gen = state.fieldGen[kind];
        recent[kind] = recent[kind].filter(row => row.id !== target.id);
        querying = null;
        queryError = '';
        state.lens = null;
        state.showAllRiver = false;
        if (keepNearby) dropHover();
        else state.nearby = nearby;
        // 跨场跳转或切换快照时，来源详情可能早于当前快照；绝不能把旧下标套在另一个节点上。
        const index = target.index ?? null;
        const stale = index != null && !hasNode(f, index, target.id);
        state.selected = {
            kind,
            index: stale ? null : index,
            id: target.id,
            outside: index == null || stale,
            fieldRef: f,
            generation: gen,
        };
        if (stale || target.id == null) {
            holdSelection = null;
            state.detail = { failed: '节点与当前快照不匹配，请重新打开场图。' };
            renderNav3D();
            renderSide();
            schedule();
            return;
        }
        if (in3D()) {
            holdSelection = null;
            state.detail = null;
        } else {
            holdSelection = { selected: keepDetail ? previous : null };
            if (!keepDetail) state.detail = null;
        }
        if (center && index != null && state.view === 'panorama') reveal(index, center === 'always');
        renderNav3D();
        if (in3D()) renderSide();
        schedule();
        // 超过 150 ms 仍未返回时显示不遮画布的“读取关系中”提示，允许随时离开。
        slowDetailTimer = win.setTimeout(() => {
            if (disposed || mine !== requestToken || state.detail) return;
            slowDetailNotice = true;
            renderNav3D();
        }, 150);
        try {
            const detail = await source.get(scoped(`/field/${kind}/node/${target.id}`));
            if (mine !== requestToken || disposed || field() !== f || state.fieldGen[kind] !== gen) return;
            clearSlowTimer();
            holdSelection = null;
            if (!detail || detail.kind !== kind || (detail.id != null && String(detail.id) !== String(target.id))
                || (detail.inField && (detail.id == null || !hasNode(f, detail.index, detail.id)))
                || (index != null && (!detail.inField || index !== detail.index))) {
                throw new Error('节点已过期或与当前快照不匹配，请重新打开场图。');
            }
            if (detail.inField && index == null) {
                state.selected = { kind, index: detail.index, id: detail.id, outside: false, fieldRef: f, generation: gen };
                if (center && state.view === 'panorama') reveal(detail.index, center === 'always');
            }
            state.detail = detail;
        } catch (error) {
            if (mine !== requestToken || disposed || field() !== f || state.fieldGen[kind] !== gen) return;
            clearSlowTimer();
            holdSelection = null;
            state.detail = { failed: error.message };
        }
        renderNav3D();
        renderSide();
        schedule();
    }

    function clearSelection() {
        rememberSelection();
        requestToken++;
        holdSelection = null;
        clearSlowTimer();
        querying = null;
        queryError = '';
        state.selected = null;
        state.detail = null;
        state.nearby = null;
        state.lens = null;
        state.showAllRiver = false;
        renderNav3D();
        renderSide();
        schedule();
    }

    /** target：节点编号，或 { message: 对话消息的 hash }。 */
    async function runQuery(target) {
        if (disposed) return;
        const kind = state.kind;
        const job = {};
        querying = job;
        queryError = '';
        const route = target && typeof target === 'object'
            ? `/field/${kind}/query?message=${encodeURIComponent(target.message)}`
            : `/field/${kind}/query?node=${encodeURIComponent(target)}`;
        schedule();
        try {
            const result = await source.get(scoped(route));
            if (disposed || job !== querying) return;
            const f = field();
            if (!f || result.theta.length !== f.count || result.distance.length !== f.count
                || (result.query.message == null && result.query.index != null && !hasNode(f, result.query.index, target))) {
                throw new Error('查询与当前快照不匹配，请重新打开场图。');
            }
            const prepared = prepareQuery(result);
            if (!prepared.byDistance.length) throw new Error('当前快照没有可比较的节点。');
            state.query[kind] = prepared;
            state.window[kind] = null;
            leaveProjection();
            state.view = 'query';
        } catch (error) {
            if (disposed || job !== querying) return;
            querying = null;
            queryError = error.message;
        }
        renderHead();
        renderSide();
        schedule();
    }

    /** 排名在这里算：双曲距离从小到大、夹角从小到大（等于余弦从大到小）。 */
    function prepareQuery(result) {
        const count = result.theta.length;
        const usable = [];
        for (let i = 0; i < count; i++) if (i !== result.query.index && result.distance[i] != null) usable.push(i);
        const byDistance = usable.slice().sort((a, b) => result.distance[a] - result.distance[b] || a - b);
        const byCosine = usable.slice().sort((a, b) => result.theta[a] - result.theta[b] || a - b);
        const distanceRank = new Int32Array(count);
        const cosineRank = new Int32Array(count);
        byDistance.forEach((i, r) => { distanceRank[i] = r + 1; });
        byCosine.forEach((i, r) => { cosineRank[i] = r + 1; });
        return {
            ...result, byDistance, byCosine, distanceRank, cosineRank,
            thetaMin: result.theta[byCosine[0]], thetaMax: result.theta[byCosine[byCosine.length - 1]],
        };
    }

    // ---------- 全景图的镜头 ----------
    function fitCamera() {
        const f = field();
        const outer = f ? f.radiusRange[1] : 0.65;
        // 回放的底图不标话题团名称，两边不用留那么宽；上沿有查询文字，整圈往下让一点。
        const labelRoom = replay ? 100 : 300;
        const scale = Math.max(40, Math.min((size.width - labelRoom) / (2 * (outer + 0.05)), (size.height - 110) / (2 * (outer + 0.06))));
        return { scale, x: size.width / 2, y: size.height / 2 + (replay ? 12 : -8), base: scale };
    }
    function camera() {
        if (!state.camera[state.kind]) state.camera[state.kind] = fitCamera();
        return state.camera[state.kind];
    }
    const world = (radius, angle) => [radius * Math.sin(angle), -radius * Math.cos(angle)];
    function centerOn(index) {
        const f = field();
        const cam = ownCamera();
        cam.x = size.width / 2 - f.wx[index] * cam.scale;
        cam.y = size.height / 2 - f.wy[index] * cam.scale;
    }

    /** 跳到一个节点：已经在画面里就不动镜头，不在才把它移到中间。 */
    function reveal(index, always = false) {
        const f = field();
        if (!f || !hasNode(f, index)) return;
        if (in3D()) {
            command3D = { index, recordHistory: true, historyMeta: historyMeta() };
            if (state.focus3D[state.kind] !== f.group[index]) {
                state.focus3D[state.kind] = null;
                state.focusSector3D[state.kind] = null;
            }
            schedule();
            return;
        }
        const cam = camera();
        const x = cam.x + f.wx[index] * cam.scale;
        const y = cam.y + f.wy[index] * cam.scale;
        if (always || x < 60 || y < 40 || x > size.width - 60 || y > size.height - 60) centerOn(index);
    }
    function zoomAt(x, y, factor) {
        const cam = ownCamera();
        const next = Math.max(cam.base * 0.6, Math.min(cam.base * 40, cam.scale * factor));
        const ratio = next / cam.scale;
        cam.x = x - (x - cam.x) * ratio;
        cam.y = y - (y - cam.y) * ratio;
        cam.scale = next;
    }

    // ---------- 查询视图的窗口 ----------
    function plotBox() {
        return { left: 66, right: size.width - 26, top: 46, bottom: size.height - 108 };
    }
    function currentSlice() {
        const f = field();
        if (!query()?.metricMode || !f) return null;
        if (f.chart === undefined) f.chart = metricChart(f.geometry, f.radiusRange);
        if (!f.chart) return null;
        const [from, to] = queryWindow();
        return sliceViewport(f.chart, from, to, plotBox());
    }
    function queryWindow() {
        const q = query();
        if (!state.window[state.kind]) {
            const last = q.byDistance[Math.min(q.byDistance.length - 1, 59)];
            state.window[state.kind] = [Math.max(0, Math.floor(q.thetaMin - 1.5)), Math.min(180, Math.ceil(q.theta[last] + 2))];
        }
        return state.window[state.kind];
    }

    // ---------- 画 ----------
    function schedule() {
        if (frame || disposed || doc.hidden) return;
        frame = win.requestAnimationFrame(() => { frame = 0; draw(); });
    }

    function onVisibility() {
        if (doc.hidden) {
            if (frame) win.cancelAnimationFrame(frame);
            frame = 0;
            atlas3D?.cancelFlight?.();
            atlas3D?.hide();
        } else {
            resize();
            schedule();
        }
    }
    function resize() {
        const rect = stage.getBoundingClientRect();
        const ratio = win.devicePixelRatio || 1;
        const width = Math.max(1, Math.round(rect.width));
        const height = Math.max(1, Math.round(rect.height));
        if (width === size.width && height === size.height && ratio === size.ratio) return;
        const first = !size.width;
        const previous = size;
        size = { width, height, ratio };
        canvas.width = Math.round(width * ratio);
        canvas.height = Math.round(height * ratio);
        hoverCanvas.width = canvas.width;
        hoverCanvas.height = canvas.height;
        if (!first) {
            // 尺寸变了：没动过镜头的重新适配，动过的保持中心。
            for (const kind of Object.keys(state.camera)) {
                const cam = state.camera[kind];
                if (!cam) continue;
                if (!cam.touched) { state.camera[kind] = null; continue; }
                cam.x += (width - previous.width) / 2;
                cam.y += (height - previous.height) / 2;
            }
        }
        schedule();
    }

    // 已经占住的地方：名称，以及要让开的节点。一个像素一格记在一张表里，十万个节点也只是往表里写数，不用两两比。
    let taken = new Uint8Array(0);
    function labeler(ctx) {
        const columns = size.width;
        const lines = size.height;
        if (taken.length !== columns * lines) taken = new Uint8Array(columns * lines);
        else taken.fill(0);
        // 四舍五入到整格：两个挨着但不相交的框不会被算成相撞。这两个函数每帧要被叫上十万次，所以不建临时对象。
        const block = (x0, y0, x1, y1) => {
            const left = Math.max(0, Math.round(x0));
            const right = Math.min(columns, Math.round(x1));
            const bottom = Math.min(lines, Math.round(y1));
            if (right <= left) return;
            for (let y = Math.max(0, Math.round(y0)); y < bottom; y++) {
                const row = y * columns;
                for (let x = left; x < right; x++) taken[row + x] = 1;
            }
        };
        const free = (x0, y0, x1, y1) => {
            const left = Math.max(0, Math.round(x0));
            const right = Math.min(columns, Math.round(x1));
            const bottom = Math.min(lines, Math.round(y1));
            for (let y = Math.max(0, Math.round(y0)); y < bottom; y++) {
                const row = y * columns;
                for (let x = left; x < right; x++) if (taken[row + x]) return false;
            }
            return true;
        };
        return {
            reserve(x, y, radius) { block(x - radius, y - radius, x + radius, y + radius); },
            block,
            /**
             * 先试点的右边，放不下试左边；都放不下就不标，返回 null；标上了返回名称占的框 [左, 上, 右, 下]。
             * force 时一定标在右边。width 是已经量过的字宽，给了就不再量。
             */
            place(text, x, y, { fill = color.text2, fontSpec = font(11.5), gap = 7, force = false, maxWidth = 220, align = null, width = 0 } = {}) {
                ctx.font = fontSpec;
                let shown = text;
                if (!width) width = ctx.measureText(shown).width;
                while (width > maxWidth && shown.length > 2) { shown = shown.slice(0, -1); width = ctx.measureText(shown).width; }
                const tries = align === 'left' ? [x + gap] : align === 'right' ? [x - gap - width] : [x + gap, x - gap - width];
                for (const left of tries) {
                    if (!force && (left < 4 || left + width > size.width - 4 || !free(left - 2, y - 8, left + width + 2, y + 8))) continue;
                    block(left - 2, y - 8, left + width + 2, y + 8);
                    ctx.textAlign = 'left';
                    ctx.textBaseline = 'middle';
                    ctx.lineJoin = 'round';
                    ctx.lineWidth = 3;
                    ctx.strokeStyle = color.ink;
                    ctx.strokeText(shown, left, y);
                    ctx.fillStyle = fill;
                    ctx.fillText(shown, left, y);
                    return [left - 2, y - 8, left + width + 2, y + 8];
                }
                return null;
            },
        };
    }
    // 悬停名称是图内的临时标注，不占普通名称名额，不改变选择或侧栏。
    function drawHoverName(ctx, label, text, x, y, bounds) {
        if (!text) return;
        const left = bounds.left + 4, right = bounds.right - 4;
        const style = font(12.5, 600);
        ctx.font = style;
        const width = Math.min(ctx.measureText(text).width, 280, Math.max(1, right - left));
        const start = x + 12 + width <= right ? x + 12 : x - 12 - width;
        const top = Math.max(bounds.top + 9, Math.min(bounds.bottom - 9, y));
        label.place(text, Math.max(left, Math.min(right - width, start)), top, {
            align: 'left', gap: 0, force: true, maxWidth: width, fontSpec: style, fill: color.text,
        });
    }
    /** 节点名称按默认字号画出来有多宽：量一次记住，字体换了（网页字体到货）再重量。 */
    function labelWidth(ctx, f, i) {
        if (!f.labelWidth[i]) {
            ctx.font = font(11.5);
            f.labelWidth[i] = ctx.measureText(f.labels[i]).width || 0.01;
        }
        return f.labelWidth[i];
    }

    function diamond(ctx, x, y, r) {
        ctx.beginPath();
        ctx.moveTo(x, y - r);
        ctx.lineTo(x + r, y);
        ctx.lineTo(x, y + r);
        ctx.lineTo(x - r, y);
        ctx.closePath();
    }
    function dot(ctx, x, y, r) {
        ctx.beginPath();
        ctx.arc(x, y, r, 0, TAU);
    }

    function draw() {
        if (disposed || doc.hidden || !size.width) return;
        const f = field();
        showMessage(!f ? fieldError || '正在读取' : querying ? '正在计算' : queryError);
        if (!f?.count) {
            if (f) showMessage('当前快照没有节点。');
            if (in3D()) { atlas3D?.hide(); return; }
        } else if (in3D()) {
            draw3D(f);
            return;
        }
        const ctx = canvas.getContext('2d');
        ctx.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
        ctx.clearRect(0, 0, size.width, size.height);
        resetHits(f?.count || 0);
        groupBoxes = [];
        named.clear();
        if (!f?.count || state.view !== 'panorama') { clearMiniDrag(); mini.hidden = true; }
        if (f?.count) {
            stepMotion(f);
            if (state.view === 'query') {
                if (query()) drawQuery(ctx, f, query());
                else if (!querying && !queryError) showMessage(state.available[state.kind]?.available === false ? state.available[state.kind].reason : (state.messages ? '在全景图里点选一个节点再按“以此为查询”，或者在右边选一条对话消息。' : '先在全景图里点选一个节点，再按“以此为查询”。'));
            } else {
                drawPanorama(ctx, f);
            }
        }
        // 底图变了（镜头、选择、展开），指针下面的圈和名称跟着重画到新位置。
        drawHoverOverlay();
    }

    /** 选中节点要画的连线：[{ index, weight, wormhole }]，weight 归一到 0–1；导航图的线不分粗细、保持接口顺序。 */
    function activeLinks(f, { for3D = false } = {}) {
        const wrap = (links, total = links.length) => (for3D ? { links, total } : links);
        const d = state.detail;
        const sel = for3D ? state.selected : shownSelection();
        if (!d?.inField || d.failed || !sel || sel.kind !== state.kind || sel.index == null
            || (sel.fieldRef && sel.fieldRef !== f)) return wrap([]);
        if (state.kind === 'tag' && state.lines === 'river' && d.river) {
            const merged = new Map();
            let top = 1e-9;
            for (const row of [...d.river.incoming, ...d.river.outgoing]) {
                if (!hasNode(f, row.index, row.id) || !Number.isFinite(row.weight)) continue;
                const prev = merged.get(row.index);
                const weight = Math.max(prev?.weight || 0, row.weight);
                const wormhole = Boolean(prev?.wormhole || row.wormhole);
                merged.set(row.index, { weight, wormhole });
                top = Math.max(top, row.weight);
            }
            const ordered = Array.from(merged, ([index, info]) => ({
                index,
                weight: info.weight / top,
                wormhole: info.wormhole,
            })).sort((a, b) => b.weight - a.weight || a.index - b.index);
            const total = ordered.length;
            if (for3D && !state.showAllRiver && total > RIVER_DEFAULT_LIMIT) {
                return wrap(ordered.slice(0, RIVER_DEFAULT_LIMIT), total);
            }
            return wrap(ordered, total);
        }
        if (state.lines === 'none' && state.kind === 'tag') return wrap([]);
        if (state.kind === 'chunk' || state.lines === 'navigation') {
            const nav = (d.navigation ?? []).filter(i => hasNode(f, i)).map(index => ({ index, weight: 0, wormhole: false }));
            return wrap(nav, nav.length);
        }
        return wrap([]);
    }

    function drawRiverEdge(ctx, x0, y0, x1, y1, width) {
        const dx = x1 - x0;
        const dy = y1 - y0;
        const length = Math.hypot(dx, dy);
        if (length === 0) return;

        const half = width / 2;
        const tip = half * 0.55;
        const taper = Math.min(48, length * 0.22);
        const third = taper / 3;
        const far = length - taper;
        const ux = dx / length;
        const uy = dy / length;

        ctx.save();
        ctx.transform(ux, uy, -uy, ux, x0, y0);
        ctx.fillStyle = color.mark;
        ctx.beginPath();
        ctx.moveTo(0, tip);
        // 控制点在轴向三等分、在端部与主体处水平相接，宽度按 smoothstep 过渡。
        ctx.bezierCurveTo(third, tip, taper - third, half, taper, half);
        ctx.lineTo(far, half);
        ctx.bezierCurveTo(far + third, half, length - third, tip, length, tip);
        ctx.lineTo(length, -tip);
        ctx.bezierCurveTo(length - third, -tip, far + third, -half, far, -half);
        ctx.lineTo(taper, -half);
        ctx.bezierCurveTo(taper - third, -half, third, -tip, 0, -tip);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
    }

    /** 回放画光晕要两样东西：现在是不是浅色底；一种颜色的全透明写法（渐变到 transparent 在浅色底上会带出灰边）。 */
    function replayTintOf() {
        if (replayTint) return replayTint;
        const probe = doc.createElement('canvas');
        probe.width = probe.height = 1;
        const ctx = probe.getContext('2d', { willReadFrequently: true });
        const rgb = css => {
            ctx.clearRect(0, 0, 1, 1);
            ctx.fillStyle = '#000';
            ctx.fillStyle = css;
            ctx.fillRect(0, 0, 1, 1);
            return ctx.getImageData(0, 0, 1, 1).data;
        };
        const [r, g, b] = rgb(color.ink);
        const cleared = new Map();
        replayTint = {
            light: 0.2126 * r + 0.7152 * g + 0.0722 * b > 140,
            clear(css) {
                if (!cleared.has(css)) { const [cr, cg, cb] = rgb(css); cleared.set(css, `rgba(${cr}, ${cg}, ${cb}, 0)`); }
                return cleared.get(css);
            },
        };
        return replayTint;
    }

    function drawPanorama(ctx, f) {
        const cam = camera();
        if (replay && !cam.touched) {
            // 回放的镜头没有被人动过时一直取整圈；刚进回放的那一小段，从浏览时的镜头（entryCam.from）滑过来。
            const wide = fitCamera();
            const entry = replayFrame?.entryCam;
            for (const axis of ['x', 'y', 'scale']) cam[axis] = entry ? entry.from[axis] + (wide[axis] - entry.from[axis]) * entry.mix : wide[axis];
            cam.base = wide.base;
        }
        const [inner, outer] = f.radiusRange;
        const sx = (wx) => cam.x + wx * cam.scale;
        const sy = (wy) => cam.y + wy * cam.scale;
        const zoom = cam.scale / cam.base;

        // 刻度圈：里外边界实线，中间每 0.1 一圈点线。
        ctx.lineWidth = 1;
        for (let r = inner; r <= outer + 1e-6; r += 0.05) {
            const edge = Math.abs(r - inner) < 1e-6 || Math.abs(r - outer) < 1e-6;
            ctx.strokeStyle = edge ? color.line : color.lineSoft;
            ctx.setLineDash(edge ? [] : [1, 5]);
            dot(ctx, cam.x, cam.y, r * cam.scale);
            ctx.stroke();
        }
        ctx.setLineDash([]);
        ctx.strokeStyle = color.line;
        dot(ctx, cam.x, cam.y, (outer + 0.012) * cam.scale);
        ctx.stroke();

        // 半径标尺：立在正上方的接缝处。
        ctx.strokeStyle = color.umber;
        ctx.fillStyle = color.umber;
        ctx.font = font(10.5);
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';
        // 回放的底图只留刻度圈，不立标尺：那里要画亮起的点和连线。
        if (!replay) {
            ctx.beginPath();
            ctx.moveTo(cam.x, sy(-inner));
            ctx.lineTo(cam.x, sy(-outer));
            ctx.stroke();
        }
        for (let r = inner, step = 0; !replay && r <= outer + 1e-6; r += 0.05, step++) {
            const y = sy(-r);
            ctx.beginPath();
            ctx.moveTo(cam.x - (step % 2 ? 2 : 4), y);
            ctx.lineTo(cam.x + (step % 2 ? 2 : 4), y);
            ctx.stroke();
            if (step % 2 === 0 && cam.scale * 0.1 > 26) ctx.fillText(r.toFixed(2), cam.x + 7, y);
        }

        // 圆心的题名。
        if (inner * cam.scale > 96) {
            ctx.textAlign = 'center';
            ctx.fillStyle = color.umber;
            ctx.font = font(11, 400, fontLetter);
            ctx.fillText(state.kind === 'tag' ? 'T A G   F I E L D' : 'C H U N K   F I E L D', cam.x, cam.y - 24);
            ctx.fillStyle = color.text;
            ctx.font = font(17, 600);
            ctx.fillText(state.kind === 'tag' ? '双曲 Tag 场' : '双曲 Chunk 场', cam.x, cam.y);
            ctx.fillStyle = color.text3;
            ctx.font = font(12);
            // 回放的底图没有话题团的数据，只写节点数。
            ctx.fillText(replay ? `${f.count} 个节点` : `${f.count} 个节点 · ${f.groups.length} 个话题团`, cam.x, cam.y + 24);
        }

        const links = activeLinks(f);
        const linked = new Map(links.map(link => [link.index, link.weight]));
        const shownSelected = shownSelection();
        const picked = shownSelected && shownSelected.kind === state.kind ? shownSelected.index : null;
        const dimOthers = picked != null && links.length > 0;
        const focused = state.focus[state.kind] ?? null;
        const label = labeler(ctx);
        // 整圈看不全时左上角有缩略图：名称不往它下面放。
        const ring = outer * cam.scale;
        const showMini = cam.x - ring < 0 || cam.y - ring < 0 || cam.x + ring > size.width || cam.y + ring > size.height;
        if (showMini) label.block(0, 0, 14 + MINI + 6, 14 + MINI + 6);
        // 左下角的图版说明也不让名称压上去。


        // 话题团的弧和名称。展开的那一团用陶土色，指针指着的那一团提亮：两种都表示点下去会展开或收起。
        f.groups.forEach((group, index) => {
            const [from, to] = f.arcs[index];
            const r = (outer + 0.03) * cam.scale;
            ctx.strokeStyle = index === focused ? color.terra : index === hoverGroup ? color.text : color.text3;
            ctx.lineWidth = index === focused ? 2 : index === hoverGroup ? 1.6 : 1;
            ctx.beginPath();
            ctx.arc(cam.x, cam.y, r, from - Math.PI / 2, to - Math.PI / 2);
            ctx.stroke();
            ctx.lineWidth = 1;
            for (const a of [from, to]) {
                const [x0, y0] = world(outer + 0.022, a);
                const [x1, y1] = world(outer + 0.038, a);
                ctx.beginPath();
                ctx.moveTo(sx(x0), sy(y0));
                ctx.lineTo(sx(x1), sy(y1));
                ctx.stroke();
            }
        });
        const groupLabels = f.groups.map((group, index) => {
            const middle = (f.arcs[index][0] + f.arcs[index][1]) / 2;
            const [wx, wy] = world(outer + 0.052, middle);
            return { group, index, x: sx(wx), y: sy(wy), right: Math.sin(middle) >= 0 };
        }).sort((a, b) => (b.index === focused) - (a.index === focused) || b.group.count - a.group.count);

        // 回放：把播放器这一帧的内容画上去。layer 是 'edges'（连线）或 'points'（点和开场的能量条）。
        function paintReplay(layer) {
            if (!replayFrame || !f.replayIndices) return;
            const position = id => {
                const i = f.replayIndices.get(id);
                return i == null ? null : [sx(f.wx[i]), sy(f.wy[i])];
            };
            ctx.save();
            replay.paint(ctx, replayFrame, position, color, layer, { width: size.width, height: size.height, font, ...replayTintOf() });
            ctx.restore();
        }

        // 连线画在点的下面。
        if (!(replayFrame?.shade > 0)) paintReplay('edges');
        if (picked != null && links.length) {
            const river = state.kind === 'tag' && state.lines === 'river';
            const x0 = sx(f.wx[picked]);
            const y0 = sy(f.wy[picked]);
            for (const link of links) {
                const x1 = sx(f.wx[link.index]);
                const y1 = sy(f.wy[link.index]);
                if (river) {
                    // keep every edge visible while giving weaker co-occurrences less contrast.
                    const alpha = 0.13 + 0.72 * link.weight ** 1.35;
                    ctx.globalAlpha = relationPreview == null ? alpha : link.index === relationPreview ? 1 : alpha * 0.45;
                    drawRiverEdge(ctx, x0, y0, x1, y1, 0.6 + 2 * link.weight);
                } else {
                    ctx.strokeStyle = color.text2;
                    ctx.globalAlpha = 0.4;
                    ctx.lineWidth = 0.7;
                    ctx.beginPath();
                    ctx.moveTo(x0, y0);
                    ctx.lineTo(x1, y1);
                    ctx.stroke();
                }
            }
            ctx.globalAlpha = 1;
        }

        // 节点。Tag 按入度分位分三档大小，像星图里的星等。放大时点和标记一起长大，相互的比例不变。
        const grow = Math.min(1.9, Math.max(1, Math.sqrt(zoom)));
        // 节点很多时（一万二以上）整圈看会糊成一片：点画小一些、淡一些，放大后恢复原样。
        const crowd = Math.sqrt(12000 / Math.max(12000, f.count));
        const thin = Math.min(1, Math.max(0.5, crowd) * Math.max(1, zoom));
        // 回放时底图的点压暗，让亮起来的点和线看得清。
        const fade = Math.min(1, Math.max(0.4, crowd) * Math.max(1, zoom)) * (replay ? 0.32 : 1);
        dotScale = { grow, thin };
        const radiusOf = i => {
            const q = f.quantile ? f.quantile[i] : 0.5;
            return (q >= 0.9 ? 2.3 : q >= 0.6 ? 1.7 : 1.25) * grow * thin;
        };
        // 要标名称的时候，先把每个节点占的位置记下，名称只放在空处，不盖住别的点。
        const labelling = !replay && (zoom >= 1.7 || links.length > 0 || focused != null);
        const marked = [];            // 画面里带入口、地标记号的节点
        // 三档大小各攒一批坐标，一批只上一次色：十万个点也只有几次填充。展开了话题团时，别的团另攒三批，画淡一些。
        const tiers = [[], [], [], [], [], []];
        const tierRadius = [2.3 * grow * thin, 1.7 * grow * thin, 1.25 * grow * thin];
        const plain = linked.size === 0 && picked == null;
        for (let i = 0; i < f.count; i++) {
            const x = cam.x + f.wx[i] * cam.scale;
            const y = cam.y + f.wy[i] * cam.scale;
            if (x < -12 || y < -12 || x > size.width + 12 || y > size.height + 12) continue;
            if (f.flags[i]) marked.push(i);
            // 回放里只有亮着的点能指、能点。
            const light = replay && replayFrame?.points?.get(f.ids[i]);
            if (!replay || (light && Math.max(light.solid, light.hollow) > 0.15)) addHit(i, x, y);
            const q = f.quantile ? f.quantile[i] : 0.5;
            const tier = q >= 0.9 ? 0 : q >= 0.6 ? 1 : 2;
            const special = !plain && (i === picked || linked.has(i));
            // 选中了节点、别的点已经压暗时，只让选中的和连着的点占位置：连着的点名称照旧全标，压在暗掉的点上没有关系。
            if (labelling && (!dimOthers || special)) label.reserve(x, y, tierRadius[tier] + 1.5);
            if (special) continue;
            tiers[tier + (focused != null && f.group[i] !== focused ? 3 : 0)].push(x, y);
        }
        const tierStyle = [[2.3, color.text, 1], [1.7, color.text2, 0.85], [1.25, color.text2, 0.62]];
        tiers.forEach((points, batch) => {
            if (!points.length) return;
            const tier = batch % 3;
            const [base, fill, alpha] = tierStyle[tier];
            const r = base * grow * thin;
            ctx.globalAlpha = dimOthers ? 0.28 : alpha * (tier ? fade : Math.max(fade, 0.8)) * (batch >= 3 ? 0.5 : 1);
            ctx.fillStyle = fill;
            ctx.beginPath();
            if (r < 1.2 || (points.length > 60000 && r < 2)) {
                // 小到一个像素上下时画成方块，比画圆快得多，也看不出差别；一批有几万个点时，稍大一些的也这样画。
                for (let k = 0; k < points.length; k += 2) ctx.rect(points[k] - r, points[k + 1] - r, r * 2, r * 2);
            } else {
                for (let k = 0; k < points.length; k += 2) {
                    ctx.moveTo(points[k] + r, points[k + 1]);
                    ctx.arc(points[k], points[k + 1], r, 0, TAU);
                }
            }
            ctx.fill();
        });
        ctx.globalAlpha = 1;

        // 入口、地标：画在点的上面，大小跟着点走，线下垫一道墨色，放大以后也不会被点盖住。
        const stroke = (width, style) => { ctx.lineWidth = width; ctx.strokeStyle = style; ctx.stroke(); };
        for (const i of marked) {
            const flags = f.flags[i];
            const x = sx(f.wx[i]);
            const y = sy(f.wy[i]);
            const r = radiusOf(i);
            // 选中节点后，无关的点压暗了，它们的记号也一起压暗；选中的和连着的点保持原样。
            ctx.globalAlpha = dimOthers && i !== picked && !linked.has(i) ? 0.28 : 1;
            if (state.marks.shell && flags & FLAG_SHELL) {
                const half = r + 2.2 * grow;
                ctx.beginPath();
                ctx.rect(x - half, y - half, half * 2, half * 2);
                stroke(1, color.text3);
            }
            if (state.marks.direction && flags & FLAG_DIRECTION) {
                const arm = r + 3.8 * grow;
                ctx.beginPath();
                ctx.moveTo(x - arm, y);
                ctx.lineTo(x + arm, y);
                ctx.moveTo(x, y - arm);
                ctx.lineTo(x, y + arm);
                stroke(1.2 * grow + 2.4, color.ink);
                stroke(1.2 * grow, color.umber);
                ctx.fillStyle = color.text;
                dot(ctx, x, y, Math.min(r, 1.5 * grow));
                ctx.fill();
            }
            if (state.marks.entry && flags & FLAG_ENTRY) {
                diamond(ctx, x, y, r + 4.4 * grow);
                stroke(1.3 * grow + 2.4, color.ink);
                stroke(1.3 * grow, color.text);
            }
        }
        ctx.globalAlpha = 1;

        // 回放：先用底色把底图再罩暗一层（shade），再画这一步的连线和点。停靠在右上角的 Tag 场只罩圆盘那一块。
        if (replayFrame?.shade > 0) {
            ctx.globalAlpha = replayFrame.shade;
            ctx.fillStyle = color.ink;
            if (replayFrame.roundShade) {
                dot(ctx, cam.x, cam.y, (outer + 0.035) * cam.scale);
                ctx.fill();
            } else {
                ctx.fillRect(0, 0, size.width, size.height);
            }
            ctx.globalAlpha = 1;
            paintReplay('edges');
        }
        paintReplay('points');

        // 连着的节点、选中的节点。
        for (const [i] of linked) {
            if (i === picked) continue;
            ctx.fillStyle = state.kind === 'tag' && state.lines === 'river' ? color.mark : color.text;
            dot(ctx, sx(f.wx[i]), sy(f.wy[i]), 3);
            ctx.fill();
        }
        // 上一次点下去的地方附近的几个节点（右侧栏里列着）：各套一个细圈，看得出列的是哪几个。
        if (state.nearby && state.nearby.kind === state.kind) {
            ctx.strokeStyle = color.text2;
            ctx.lineWidth = 1;
            for (const i of state.nearby.indices) {
                if (i === picked || i >= f.count) continue;
                dot(ctx, sx(f.wx[i]), sy(f.wy[i]), radiusOf(i) + 3.5);
                ctx.stroke();
            }
        }
        if (picked != null) {
            const x = sx(f.wx[picked]);
            const y = sy(f.wy[picked]);
            ctx.fillStyle = color.terra;
            dot(ctx, x, y, 5);
            ctx.fill();
            ctx.strokeStyle = color.terraHi;
            ctx.lineWidth = 1;
            dot(ctx, x, y, 9.5);
            ctx.stroke();
            label.reserve(x, y, 10);
            label.place(f.labels[picked], x, y, { fill: color.text, fontSpec: font(12.5, 600), gap: 14, force: true, maxWidth: 280 });
            named.add(picked);
        }
        // 指针下面的节点画在上面那一层，见 drawHoverOverlay。

        // 名称：话题团 → 连着的节点 → 放大或展开以后按里圈优先。
        for (const item of groupLabels) {
            const text = item.group.label || '';
            if (!text) continue;
            const lit = item.index === focused || item.index === hoverGroup;
            const box = label.place(text, item.x, item.y, {
                fill: item.index === focused ? color.terraHi : color.text, fontSpec: font(12, lit ? 600 : 400), gap: 0,
                align: item.right ? 'left' : 'right', maxWidth: item.index === focused ? 280 : 150, force: item.index === focused,
            });
            if (box) groupBoxes.push({ box, index: item.index });
        }
        if (replayFrame && f.replayIndices) {
            // 回放要标名称的点（名称随点的明暗渐显）。
            for (const [id, alpha] of replayFrame.labels) {
                const i = f.replayIndices.get(id);
                if (i == null || !f.labels[i]) continue;
                ctx.globalAlpha = alpha;
                if (label.place(f.labels[i], sx(f.wx[i]), sy(f.wy[i]), { fill: color.text, gap: 11 })) named.add(i);
            }
            ctx.globalAlpha = 1;
        }
        if (links.length) {
            const ordered = links.slice().sort((a, b) => b.weight - a.weight || f.radius[a.index] - f.radius[b.index]);
            for (const link of ordered.slice(0, 40)) {
                if (label.place(f.labels[link.index], sx(f.wx[link.index]), sy(f.wy[link.index]), { fill: color.text })) named.add(link.index);
            }
        }
        if (!replay && (zoom >= 1.7 || focused != null) && !dimOthers) {
            // 没放大、只是展开了话题团时，只标展开的那一团。放不下的名称试到一定数目就停，节点再多也不会拖慢。
            const budget = Math.min(140, Math.round(18 * Math.max(zoom, focused != null ? 2.4 : 0)));
            let placed = 0;
            let tried = 0;
            for (const i of f.byRadius) {
                if (placed >= budget || tried >= budget * 8) break;
                if (zoom < 1.7 && f.group[i] !== focused) continue;
                const x = sx(f.wx[i]);
                const y = sy(f.wy[i]);
                if (x < 0 || y < 0 || x > size.width || y > size.height) continue;
                tried++;
                if (label.place(f.labels[i], x, y, { width: labelWidth(ctx, f, i) })) { placed++; named.add(i); }
            }
        }
        if (relationPreview != null && picked != null && linked.has(relationPreview)) {
            const x = sx(f.wx[relationPreview]), y = sy(f.wy[relationPreview]);
            ctx.strokeStyle = color.mark;
            ctx.lineWidth = 1.5;
            dot(ctx, x, y, 7);
            ctx.stroke();
            drawHoverName(ctx, label, f.labels[relationPreview], x, y,
                { left: 0, right: size.width, top: 0, bottom: size.height });
        }
        drawMini(f, cam, showMini, picked, focused);
    }

    // ---------- 缩略图 ----------
    let miniBase = null;      // 整圈的底图（刻度圈和节点）：排布没变就不重画
    const miniScale = f => (MINI / 2 - 9) / (f.radiusRange[1] + 0.035);
    function miniBaseOf(f, ratio) {
        if (miniBase && miniBase.field === f && miniBase.version === f.version && miniBase.ratio === ratio) return miniBase.canvas;
        const base = miniBase?.canvas || doc.createElement('canvas');
        base.width = base.height = Math.round(MINI * ratio);
        const ctx = base.getContext('2d');
        ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
        ctx.clearRect(0, 0, MINI, MINI);
        const middle = MINI / 2;
        const scale = miniScale(f);
        ctx.strokeStyle = color.line;
        ctx.lineWidth = 1;
        for (const r of f.radiusRange) {
            dot(ctx, middle, middle, r * scale);
            ctx.stroke();
        }
        // 节点太多时隔几个画一个：缩略图只要看得出哪里密、哪里疏。
        const stride = Math.max(1, Math.ceil(f.count / 16000));
        ctx.fillStyle = color.text2;
        ctx.globalAlpha = Math.min(0.85, Math.max(0.3, Math.sqrt(3000 / (f.count / stride))));
        ctx.beginPath();
        for (let i = 0; i < f.count; i += stride) ctx.rect(middle + f.wx[i] * scale - 0.6, middle + f.wy[i] * scale - 0.6, 1.2, 1.2);
        ctx.fill();
        miniBase = { canvas: base, field: f, version: f.version, ratio };
        return base;
    }
    /** 主画面现在看到的范围，换到缩略图的坐标里：[左, 上, 右, 下]。 */
    function miniView(f, cam) {
        const middle = MINI / 2;
        const scale = miniScale(f) / cam.scale;
        return [middle - cam.x * scale, middle - cam.y * scale, middle + (size.width - cam.x) * scale, middle + (size.height - cam.y) * scale];
    }
    function drawMini(f, cam, show, picked, focused) {
        mini.hidden = !show;
        if (!show) return clearMiniDrag();
        const ratio = size.ratio;
        const pixels = Math.round(MINI * ratio);
        if (mini.width !== pixels) { mini.width = pixels; mini.height = pixels; }
        const ctx = mini.getContext('2d');
        ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
        ctx.clearRect(0, 0, MINI, MINI);
        ctx.drawImage(miniBaseOf(f, ratio), 0, 0, MINI, MINI);
        const middle = MINI / 2;
        const scale = miniScale(f);
        if (focused != null) {
            ctx.strokeStyle = color.terra;
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.arc(middle, middle, (f.radiusRange[1] + 0.03) * scale, f.arcs[focused][0] - Math.PI / 2, f.arcs[focused][1] - Math.PI / 2);
            ctx.stroke();
        }
        if (picked != null) {
            ctx.fillStyle = color.terra;
            dot(ctx, middle + f.wx[picked] * scale, middle + f.wy[picked] * scale, 2.6);
            ctx.fill();
        }
        // 当前看到的范围。放得很大时框会小到看不见，所以至少画 7 像素见方。
        let [left, top, right, bottom] = miniView(f, cam);
        if (right - left < 7) { const c = (left + right) / 2; left = c - 3.5; right = c + 3.5; }
        if (bottom - top < 7) { const c = (top + bottom) / 2; top = c - 3.5; bottom = c + 3.5; }
        left = Math.max(1, left);
        top = Math.max(1, top);
        right = Math.min(MINI - 1, right);
        bottom = Math.min(MINI - 1, bottom);
        ctx.fillStyle = color.terraHi;
        ctx.globalAlpha = 0.14;
        ctx.fillRect(left, top, right - left, bottom - top);
        ctx.globalAlpha = 1;
        ctx.strokeStyle = color.terraHi;
        ctx.lineWidth = 1.2;
        ctx.strokeRect(left, top, right - left, bottom - top);
    }
    let miniDrag = null;
    function miniPoint(event) {
        const rect = mini.getBoundingClientRect();
        return [event.clientX - rect.left, event.clientY - rect.top];
    }
    /** 把主画面的中心移到缩略图上的这一点。 */
    function miniMoveTo(mx, my) {
        const f = field();
        if (!f) return;
        const cam = ownCamera();
        const scale = miniScale(f);
        cam.x = size.width / 2 - (mx - MINI / 2) / scale * cam.scale;
        cam.y = size.height / 2 - (my - MINI / 2) / scale * cam.scale;
        schedule();
    }
    function onMiniDown(event) {
        if (mini.hidden || drag || miniDrag) return;
        const f = field();
        if (event.button !== 0 || !f) return;
        const [mx, my] = miniPoint(event);
        const [left, top, right, bottom] = miniView(f, camera());
        // 按在框里：拖着框走，框不跳；按在框外：框的中心直接到这一点。
        const inside = mx >= left - 4 && mx <= right + 4 && my >= top - 4 && my <= bottom + 4;
        miniDrag = { id: event.pointerId, dx: inside ? mx - (left + right) / 2 : 0, dy: inside ? my - (top + bottom) / 2 : 0 };
        miniMoveTo(mx - miniDrag.dx, my - miniDrag.dy);
        mini.setPointerCapture(event.pointerId);
    }
    function onMiniMove(event) {
        if (!miniDrag || event.pointerId !== miniDrag.id) return;
        if (!event.buttons) return clearMiniDrag();
        const [mx, my] = miniPoint(event);
        miniMoveTo(mx - miniDrag.dx, my - miniDrag.dy);
    }
    function clearMiniDrag(event) {
        if (!miniDrag || (event && event.pointerId !== miniDrag.id)) return;
        const { id } = miniDrag;
        miniDrag = null;
        if (mini.hasPointerCapture(id)) mini.releasePointerCapture(id);
    }
    function onMiniWheel(event) {
        if (!field()) return;
        event.preventDefault();
        if (drag || miniDrag) return;
        zoomAt(size.width / 2, size.height / 2, Math.exp(-event.deltaY * 0.0016));
        schedule();
    }

    function tickStep(span) {
        if (span <= 8) return 1;
        if (span <= 20) return 2;
        if (span <= 50) return 5;
        if (span <= 100) return 10;
        return 30;
    }

    /** 查询视图现在的图框，以及夹角、半径到画面坐标的换算。 */
    function queryAxes(f) {
        const slice = currentSlice();
        const box = slice || plotBox();
        const [from, to] = queryWindow();
        const [inner, outer] = f.radiusRange;
        const X = slice?.X || (theta => box.left + (theta - from) / (to - from) * (box.right - box.left));
        const Y = slice?.Y || (radius => box.bottom - (radius - (inner - 0.02)) / (outer - inner + 0.04) * (box.bottom - box.top));
        return { box, X, Y };
    }

    function drawQuery(ctx, f, q) {
        const { box, X, Y } = queryAxes(f);
        const [from, to] = queryWindow();
        const [inner, outer] = f.radiusRange;
        const chosen = state.selected && state.selected.kind === state.kind ? state.selected.index : null;
        const picked = chosen === q.query.index ? null : chosen;

        // 图框和刻度。
        ctx.lineWidth = 1;
        ctx.strokeStyle = color.line;
        ctx.strokeRect(box.left + 0.5, box.top + 0.5, box.right - box.left, box.bottom - box.top);
        ctx.font = font(11);
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'right';
        for (let r = inner, step = 0; r <= outer + 1e-6; r += 0.05, step++) {
            const y = Math.round(Y(r)) + 0.5;
            ctx.strokeStyle = color.lineSoft;
            ctx.setLineDash([1, 5]);
            ctx.beginPath();
            ctx.moveTo(box.left, y);
            ctx.lineTo(box.right, y);
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.strokeStyle = color.line;
            ctx.beginPath();
            ctx.moveTo(box.left - (step % 2 ? 3 : 6), y);
            ctx.lineTo(box.left, y);
            ctx.stroke();
            if (step % 2 === 0) { ctx.fillStyle = color.text3; ctx.fillText(r.toFixed(2), box.left - 10, y); }
        }
        const step = tickStep(to - from);
        ctx.textAlign = 'center';
        for (let t = Math.ceil(from / step) * step; t <= to + 1e-6; t += step) {
            const x = Math.round(X(t)) + 0.5;
            ctx.strokeStyle = color.line;
            ctx.beginPath();
            ctx.moveTo(x, box.bottom);
            ctx.lineTo(x, box.bottom + 6);
            ctx.moveTo(x, box.top);
            ctx.lineTo(x, box.top - 5);
            ctx.stroke();
            ctx.fillStyle = color.text3;
            ctx.fillText(`${t}°`, x, box.bottom + 16);
            ctx.fillText(Math.cos(t * Math.PI / 180).toFixed(2), x, box.top - 14);
        }
        ctx.fillStyle = color.umber;
        ctx.font = font(11.5);
        ctx.textAlign = 'right';
        ctx.fillText('与查询方向的夹角', box.right, box.bottom + 34);
        ctx.fillText('余弦', box.right, box.top - 30);
        ctx.textAlign = 'left';
        ctx.fillText('越靠左越近', box.left, box.bottom + 34);
        // 纵轴名称竖排：字一个个从上往下写。附注用竖排的直角引号括起来，引号是两道折线，自己画，不靠字体。
        {
            const x = 21;
            const step = 14.5;
            const corner = 5;
            const name = [...'节点半径'];
            const note = [...'下为里圈'];
            let y = (box.top + box.bottom) / 2 - (name.length * step + 9 + corner + 3 + note.length * step + 3 + corner) / 2;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.strokeStyle = color.umber;
            ctx.lineWidth = 1;
            for (const character of name) { ctx.fillText(character, x, y + step / 2); y += step; }
            y += 9;
            ctx.beginPath();
            ctx.moveTo(x - 5, y + 0.5);
            ctx.lineTo(x + 6.5, y + 0.5);
            ctx.lineTo(x + 6.5, y + corner + 0.5);
            ctx.stroke();
            y += corner + 3;
            for (const character of note) { ctx.fillText(character, x, y + step / 2); y += step; }
            y += 3;
            ctx.beginPath();
            ctx.moveTo(x - 6.5, y);
            ctx.lineTo(x - 6.5, y + corner + 0.5);
            ctx.lineTo(x + 5, y + corner + 0.5);
            ctx.stroke();
        }

        ctx.save();
        ctx.beginPath();
        ctx.rect(box.left + 1, box.top + 1, box.right - box.left - 1, box.bottom - box.top - 1);
        ctx.clip();

        // 等距离线：当前 K 的那条画实一点。
        const label = labeler(ctx);
        const tags = [];
        for (const contour of q.contours) {
            if (contour.points.length < 2) continue;
            const main = contour.rank === state.k;
            ctx.strokeStyle = color.mark;
            ctx.globalAlpha = main ? 0.95 : 0.5;
            ctx.lineWidth = main ? 1.4 : 1;
            ctx.setLineDash(main ? [7, 4] : [3, 5]);
            ctx.beginPath();
            contour.points.forEach(([radius, theta], n) => { if (n) ctx.lineTo(X(theta), Y(radius)); else ctx.moveTo(X(theta), Y(radius)); });
            ctx.stroke();
            const topPoint = contour.points[contour.points.length - 1];
            tags.push({ x: X(topPoint[1]), y: Y(topPoint[0]) + 12, text: `第 ${contour.rank} 近`, main });
        }
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;

        // 节点：先画远处的云，再画前 40，再画前 K。
        const k = state.k;
        const margin = 8;
        const inside = [];
        for (const i of q.byDistance) {
            const x = X(q.theta[i]);
            if (x < box.left - margin || x > box.right + margin) continue;
            inside.push(i);
        }
        for (const i of inside) {
            const rank = q.distanceRank[i];
            if (rank <= 40 || q.cosineRank[i] <= k) continue;
            ctx.fillStyle = color.text3;
            ctx.globalAlpha = 0.75;
            dot(ctx, X(q.theta[i]), Y(f.radius[i]), 1.5);
            ctx.fill();
        }
        ctx.globalAlpha = 1;
        for (const i of inside) {
            const x = X(q.theta[i]);
            const y = Y(f.radius[i]);
            const rank = q.distanceRank[i];
            const cosine = q.cosineRank[i];
            addHit(i, x, y);
            label.reserve(x, y, rank <= k || cosine <= k ? 6.5 : rank <= 40 ? 4 : 2.5);
            if (rank > 40 && cosine > k) continue;
            if (rank <= k) {
                ctx.fillStyle = cosine > k ? color.terraHi : color.terra;
                if (cosine > k) diamond(ctx, x, y, 6.5); else dot(ctx, x, y, 4.6);
                ctx.fill();
            } else if (cosine <= k) {
                ctx.strokeStyle = color.umber;
                ctx.lineWidth = 1.5;
                dot(ctx, x, y, 4.6);
                ctx.stroke();
            } else {
                ctx.fillStyle = color.text2;
                dot(ctx, x, y, 2.6);
                ctx.fill();
            }
        }
        if (picked != null && q.distance[picked] != null) {
            const x = X(q.theta[picked]);
            const y = Y(f.radius[picked]);
            ctx.strokeStyle = color.text;
            ctx.globalAlpha = 0.35;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(x, box.top);
            ctx.lineTo(x, box.bottom);
            ctx.moveTo(box.left, y);
            ctx.lineTo(box.right, y);
            ctx.stroke();
            ctx.globalAlpha = 1;
            ctx.strokeStyle = color.text;
            dot(ctx, x, y, 9);
            ctx.stroke();
            label.reserve(x, y, 10);
        }
        // 上一次点下去的地方附近的几个节点（右侧栏里列着）：各套一个细圈。
        if (state.nearby && state.nearby.kind === state.kind) {
            ctx.strokeStyle = color.text2;
            ctx.lineWidth = 1;
            for (const i of state.nearby.indices) {
                if (i === picked || q.distance[i] == null) continue;
                dot(ctx, X(q.theta[i]), Y(f.radius[i]), 7);
                ctx.stroke();
            }
        }
        // 指针下面的节点画在上面那一层，见 drawHoverOverlay。
        for (const tag of tags) {
            label.place(tag.text, tag.x, tag.y, { fill: tag.main ? color.mark : color.umber, fontSpec: font(11.5), gap: 5 });
        }
        const name = (i, options) => { if (label.place(f.labels[i], X(q.theta[i]), Y(f.radius[i]), options)) named.add(i); };
        if (picked != null && q.distance[picked] != null) name(picked, { fill: color.text, fontSpec: font(12.5, 600), gap: 13, maxWidth: 260 });
        for (const i of q.byDistance.slice(0, k)) {
            if (i !== picked) name(i, { fill: color.text, fontSpec: font(11.5), gap: 9 });
        }
        for (const i of q.byCosine.slice(0, k)) {
            if (q.distanceRank[i] > k && i !== picked) name(i, { fill: color.text2, fontSpec: font(11.5), gap: 9 });
        }
        ctx.restore();
    }

    // ---------- 指针下面的节点 ----------
    let dotScale = { grow: 1, thin: 1 };      // 全景图这一帧节点大小的两个倍数，见 drawPanorama
    /** 指针下面的节点：亮起来并套一圈，表示现在点下去选中的是它；底图上没有标名称的，在旁边标出名称。只画在上面那一层。 */
    function drawHoverOverlay() {
        if (disposed || !size.width) return;
        const ctx = hoverCanvas.getContext('2d');
        ctx.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
        ctx.clearRect(0, 0, size.width, size.height);
        const f = field();
        if (!f || hover == null || hover >= f.count) return;
        const shownSelected = shownSelection();
        // 选中的节点自己已经有圈，不再套一层。
        const picked = Boolean(shownSelected) && shownSelected.kind === state.kind && shownSelected.index === hover;
        let x, y, bounds, core, ring;
        if (state.view === 'query') {
            const q = query();
            if (!q || hover === q.query.index || q.distance[hover] == null) return;
            const { box, X, Y } = queryAxes(f);
            x = X(q.theta[hover]);
            y = Y(f.radius[hover]);
            if (x < box.left || x > box.right || y < box.top || y > box.bottom) return;
            const small = q.distanceRank[hover] > 40 && q.cosineRank[hover] > state.k;
            core = small ? 2.6 : 0;
            ring = small ? 6.5 : 8.5;
            bounds = box;
        } else {
            const cam = camera();
            x = cam.x + f.wx[hover] * cam.scale;
            y = cam.y + f.wy[hover] * cam.scale;
            if (x < -12 || y < -12 || x > size.width + 12 || y > size.height + 12) return;
            const { grow, thin } = dotScale;
            const quantile = f.quantile ? f.quantile[hover] : 0.5;
            const r = (quantile >= 0.9 ? 2.3 : quantile >= 0.6 ? 1.7 : 1.25) * grow * thin;
            const flags = f.flags[hover];
            core = r + 0.8;
            // 有记号的节点，圈套在记号外面。
            ring = state.marks.entry && flags & FLAG_ENTRY ? r + 4.4 * grow + 4
                : state.marks.direction && flags & FLAG_DIRECTION ? r + 3.8 * grow + 3 : r + 5;
            bounds = { left: 0, right: size.width, top: 0, bottom: size.height };
        }
        if (!picked) {
            if (core) {
                ctx.fillStyle = color.text;
                dot(ctx, x, y, core);
                ctx.fill();
            }
            ctx.strokeStyle = color.text;
            ctx.lineWidth = 1.2;
            dot(ctx, x, y, ring);
            ctx.stroke();
        }
        const text = f.labels[hover];
        if (!text || named.has(hover)) return;
        // 名称先放右边，放不下放左边，不出图框；太长的从末尾截短。
        const left = bounds.left + 4;
        const right = bounds.right - 4;
        ctx.font = font(12.5, 600);
        const maxWidth = Math.min(280, Math.max(1, right - left));
        let shown = text;
        let width = ctx.measureText(shown).width;
        while (width > maxWidth && shown.length > 2) { shown = shown.slice(0, -1); width = ctx.measureText(shown).width; }
        const start = Math.max(left, Math.min(right - width, x + 12 + width <= right ? x + 12 : x - 12 - width));
        const middle = Math.max(bounds.top + 9, Math.min(bounds.bottom - 9, y));
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.lineJoin = 'round';
        ctx.lineWidth = 3;
        ctx.strokeStyle = color.ink;
        ctx.strokeText(shown, start, middle);
        ctx.fillStyle = color.text;
        ctx.fillText(shown, start, middle);
    }

    // ---------- 指针 ----------
    let drag = null;         // 正在进行的拖动 { mode: normal | pan | box | cancelled, id, x, y, moved, lastX, lastY }
    const zoomBox = el(doc, 'div', 'wa-zoom-box');
    zoomBox.hidden = true;
    stage.append(zoomBox);
    let hover = null;        // 指针下面的节点（下标），没有就是 null
    let hoverGroup = null;    // 指针指着的话题团（弧或名称），没有就是 null
    let groupBoxes = [];      // 这一帧画出来的话题团名称各占的框
    function setHover(index, group = null) {
        if (index === hover && group === hoverGroup) return;
        const groupChanged = group !== hoverGroup;
        hover = index;
        hoverGroup = group;
        // 话题团的弧和名称画在底图上，指着的团变了要重画底图；只是换了节点，重画上面那一层就够。
        if (groupChanged) schedule();
        else drawHoverOverlay();
    }
    // 指针移动得比画面刷新快：一帧里只按最后的位置找一次节点。
    let hoverFrame = 0;
    let hoverPoint = null;
    function trackHover(x, y) {
        hoverPoint = [x, y];
        if (hoverFrame) return;
        hoverFrame = win.requestAnimationFrame(() => {
            hoverFrame = 0;
            if (!hoverPoint || drag || disposed) return;
            const [px, py] = hoverPoint;
            hoverPoint = null;
            const node = nearest(px, py);
            setHover(node ? node.index : null, node ? null : groupAt(px, py, true));
        });
    }
    function dropHover() {
        hoverPoint = null;
        if (hoverFrame) { win.cancelAnimationFrame(hoverFrame); hoverFrame = 0; }
        setHover(null);
    }
    function nearest(x, y, limit = NEAR) {
        let best = null;
        let bestDistance = Infinity;
        eachHitNear(x, y, limit, (k, d) => {
            // equal-distance hits must agree with the first click candidate.
            if (d < bestDistance || (d === bestDistance && hitIndex[k] < hitIndex[best])) {
                best = k;
                bestDistance = d;
            }
        });
        return best == null ? null : { index: hitIndex[best], x: hitX[best], y: hitY[best] };
    }
    /** 这一点附近的全部节点，由近到远。 */
    function around(x, y, limit = NEAR) {
        const indices = [], distances = [];
        let total = 0;
        eachHitNear(x, y, limit, (k, d) => {
            total++;
            const id = hitIndex[k];
            let i = indices.length;
            while (i && (d < distances[i - 1] || (d === distances[i - 1] && id < indices[i - 1]))) i--;
            if (i >= 12) return;
            if (indices.length === 12) { indices.pop(); distances.pop(); }
            indices.splice(i, 0, id);
            distances.splice(i, 0, d);
        });
        return { indices, total };
    }
    /** 全景图上这一点指着哪个话题团：它的名称，或者它在环外的那段弧。 */
    function groupAt(x, y, hovering = false) {
        const f = field();
        if (!f?.count || state.view !== 'panorama') return null;
        for (const item of groupBoxes) {
            if (x >= item.box[0] && x <= item.box[2] && y >= item.box[1] && y <= item.box[3]) return item.index;
        }
        // 实际文字优先，扩展区相交时取离文字最近的团。退出容差只用于悬停。
        let label = null, best = Infinity;
        for (const { box, index } of groupBoxes) {
            const d = Math.hypot(Math.max(box[0] - x, 0, x - box[2]), Math.max(box[1] - y, 0, y - box[3]));
            if (d <= (hovering && hoverGroup === index ? 14 : 8) && d < best) { label = index; best = d; }
        }
        if (label != null) return label;
        const cam = camera();
        const arc = (f.radiusRange[1] + 0.03) * cam.scale;
        const offset = Math.hypot(x - cam.x, y - cam.y) - arc;
        if (offset < -18 || offset > 30) return null;
        let angle = Math.atan2(x - cam.x, cam.y - y);
        if (angle < 0) angle += TAU;
        const slack = 4 / arc;
        const index = f.arcs.findIndex(([from, to]) => angle >= from - slack && angle <= to + slack);
        const extra = hovering && index === hoverGroup ? 6 : 0;
        return index < 0 || offset < -12 - extra || offset > 24 + extra ? null : index;
    }
    function point(event) {
        const rect = canvas.getBoundingClientRect();
        return [event.clientX - rect.left, event.clientY - rect.top];
    }
    /** 全景图里的三种拖动：左键照旧（点选，拖动平移），右键只平移，按住 Shift 的左键拉框放大。查询视图只有左键。 */
    function onDown(event) {
        if (!field()?.count || miniDrag || (drag && drag.id !== event.pointerId)) return;
        if (drag) {
            // 拖动途中再按别的键不另起一次拖动；上一次拖动没有收到松开（除这个键以外没有键按着）就先收掉。
            if (event.buttons !== (event.button === 2 ? 2 : 1)) return;
            clearDrag();
        }
        const panorama = state.view === 'panorama';
        if (event.button !== 0 && !(panorama && event.button === 2)) return;
        const mode = event.button === 2 ? 'pan' : panorama && event.shiftKey ? 'box' : 'normal';
        const [x, y] = point(event);
        drag = { mode, id: event.pointerId, x, y, moved: false, lastX: x, lastY: y };
        canvas.setPointerCapture(event.pointerId);
    }
    /** 拖动收场：松开、被系统打断、窗口失去焦点都走这里，框和指针捕获一起清掉。 */
    function stopGestures() {
        clearMiniDrag();
        clearDrag();
    }
    function clearDrag(event) {
        if (event && event.pointerId !== drag?.id) return;
        const id = drag?.id;
        drag = null;
        zoomBox.hidden = true;
        if (id != null && canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    }
    /** 从按下的地方拉到这一点的框，限制在画面以内。 */
    function boxAt(x, y) {
        x = Math.max(0, Math.min(size.width, x));
        y = Math.max(0, Math.min(size.height, y));
        return { left: Math.min(x, drag.x), top: Math.min(y, drag.y), width: Math.abs(x - drag.x), height: Math.abs(y - drag.y) };
    }
    /** 拉框途中按下右键：这次不放大，松开左键后画面不变。 */
    function cancelBox(event) {
        if (drag?.mode !== 'box' || event.button !== 2) return;
        event.preventDefault();
        drag.mode = 'cancelled';
        zoomBox.hidden = true;
    }
    function onMove(event) {
        const [x, y] = point(event);
        // 没有键按着却还记着拖动：松开那一下没有收到，就此收掉。
        if (miniDrag) return;
        if (drag && !event.buttons) clearDrag(event);
        if (!drag) { trackHover(x, y); return; }
        if (event.pointerId !== drag.id || drag.mode === 'cancelled') return;
        if (drag.mode === 'box') {
            if (event.buttons & 2) { drag.mode = 'cancelled'; zoomBox.hidden = true; return; }
            const box = boxAt(x, y);
            zoomBox.hidden = box.width < 4 || box.height < 4;
            if (!zoomBox.hidden) {
                for (const [key, value] of Object.entries(box)) zoomBox.style[key] = `${value}px`;
            }
            return;
        }
        if (!drag.moved && Math.hypot(x - drag.x, y - drag.y) < 4) return;
        drag.moved = true;
        hover = null;
        hoverGroup = null;
        if (state.view === 'query' && query()) {
            const box = currentSlice() || plotBox();
            const w = queryWindow();
            const shift = -(x - drag.lastX) / (box.right - box.left) * (w[1] - w[0]);
            const clamped = Math.max(-w[0], Math.min(180 - w[1], shift));
            state.window[state.kind] = [w[0] + clamped, w[1] + clamped];
        } else if (state.view === 'panorama') {
            const cam = ownCamera();
            cam.x += x - drag.lastX;
            cam.y += y - drag.lastY;
        }
        drag.lastX = x;
        drag.lastY = y;
        schedule();
    }
    function onUp(event) {
        if (!drag || event.pointerId !== drag.id) return;
        const { mode, moved } = drag;
        const box = mode === 'box' ? boxAt(...point(event)) : null;
        clearDrag();
        if (box && event.button === 0 && state.view === 'panorama' && box.width >= 8 && box.height >= 8) {
            // 放大到框住的范围刚好撑满画面（留一点边），框的中心移到画面中心。
            const cx = box.left + box.width / 2;
            const cy = box.top + box.height / 2;
            zoomAt(cx, cy, Math.max(1, 0.94 * Math.min(size.width / box.width, size.height / box.height)));
            const cam = camera();
            cam.x += size.width / 2 - cx;
            cam.y += size.height / 2 - cy;
            schedule();
        }
        if (mode !== 'normal' || moved || event.button !== 0) return;
        const [x, y] = point(event);
        const f = field();
        if (!f) return;
        if (replay) {
            const node = nearest(x, y);
            if (node) replay.pick?.(f.ids[node.index]);
            return;
        }
        const { indices, total } = around(x, y);
        if (total) {
            // 这一处不止一个节点：选中最近的，其余的列在右侧栏里，不用反复瞄准。
            selectNearby(f, indices, total);
            return;
        }
        const group = groupAt(x, y);
        if (group != null) toggleFocus(group);
        else if (state.selected) clearSelection();
    }
    function onWheel(event) {
        if (!field()?.count) return;
        event.preventDefault();
        if (drag || miniDrag) return;
        const [x, y] = point(event);
        const factor = Math.exp(-event.deltaY * 0.0016);
        if (state.view === 'query' && query()) {
            const box = currentSlice() || plotBox();
            const w = queryWindow();
            const span = Math.max(2, Math.min(180, (w[1] - w[0]) / factor));
            const anchor = w[0] + (x - box.left) / (box.right - box.left) * (w[1] - w[0]);
            let from = anchor - (anchor - w[0]) * span / (w[1] - w[0]);
            from = Math.max(0, Math.min(180 - span, from));
            state.window[state.kind] = [from, from + span];
        } else if (state.view === 'panorama') {
            zoomAt(x, y, factor);
        }
        schedule();
    }
    /** 复位：查询视图回到默认的夹角范围；全景图回到整圈，展开的话题团收起。 */
    function onReset() {
        if (body.hasAttribute('data-replay-playing')) { options.onReplayReset?.(); return; }
        if (state.view === 'query') { state.window[state.kind] = null; schedule(); return; }
        if (state.directory) { state.directory = null; renderSide(); }
        if (in3D()) {
            goHome3D();
            return;
        }
        const f = field();
        if (f && state.focus[state.kind] != null) { setFocus(null); return; }
        if (f?.motion) f.motion.camTo = null;
        state.camera[state.kind] = null;
        schedule();
    }

    // ---------- 查找 ----------
    let matches = [];
    let activeMatch = 0;
    function highlightMatch(index) {
        searchList.children[activeMatch]?.removeAttribute('data-active');
        activeMatch = index;
        searchList.children[index].dataset.active = 'true';
    }
    function renderSearch() {
        const text = searchInput.value.trim().toLowerCase();
        const f = field();
        if (!text || !f) { searchList.hidden = true; matches = []; return; }
        const found = [];
        const push = (item, label) => {
            if (typeof label !== 'string' || item.id == null) return;
            const at = label.toLowerCase().indexOf(text);
            if (at >= 0) found.push({ ...item, label, at });
        };
        f.labels?.forEach((label, index) => push({ index, id: f.ids[index] }, label));
        f.outside?.forEach(row => push({ index: null, id: row.id }, row.name));
        found.sort((a, b) => (a.index == null) - (b.index == null) || a.at - b.at || a.label.length - b.label.length);
        matches = found.slice(0, 14);
        searchList.replaceChildren(...matches.map(item => {
            const button = el(doc, 'button');
            button.type = 'button';
            button.append(el(doc, 'span', 'wa-fade', item.label));
            if (item.index == null) button.append(el(doc, 'span', 'wa-search-note', '未进场'));
            button.addEventListener('click', () => pickMatch(item));
            return button;
        }));
        if (!matches.length) searchList.replaceChildren(el(doc, 'div', 'wa-search-note', '没有找到'));
        if (!matches.length) searchList.firstChild.style.padding = '8px 10px';
        searchList.hidden = false;
        searchList.scrollTop = 0;
        if (matches.length) highlightMatch(0);
    }
    function pickMatch(item) {
        if (!matches.includes(item)) return;
        matches = [];
        searchList.hidden = true;
        searchInput.value = '';
        if (state.view === 'panorama' && !in3D() && item.index != null && hasNode(field(), item.index, item.id)) {
            const cam = camera();
            if (cam.scale < cam.base * 2.4) cam.scale = cam.base * 2.4;
        }
        select(state.kind, item, { center: 'always' });
    }

    // ---------- 右侧栏 ----------
    function section(caption) {
        const box = el(doc, 'section');
        if (caption) box.append(el(doc, 'div', 'wa-cap', caption));
        return box;
    }
    function rows(pairs) {
        const list = el(doc, 'dl', 'wa-rows');
        for (const [name, value] of pairs) {
            if (value == null) continue;
            list.append(el(doc, 'dt', '', name), el(doc, 'dd', '', value));
        }
        return list;
    }
    function button(text, onClick, primary = false) {
        const b = el(doc, 'button', primary ? 'wa-btn wa-btn-primary' : 'wa-btn', text);
        b.type = 'button';
        b.addEventListener('click', onClick);
        return b;
    }
    // keep relation previews local to the sidebar; never select or fetch on hover.
    let relationPreview = null;
    function setRelationPreview(index) {
        if (index === relationPreview) return;
        relationPreview = index;
        schedule();
    }
    function relationList(items, render, jump) {
        items = items.map(item => item.index != null && !hasNode(field(), item.index, item.id)
            ? { ...item, index: null, stale: true } : item);
        const list = nodeList(items, (row, item) => {
            render(row, item);
            if (item.index != null) row.dataset.relationIndex = String(item.index);
        }, jump);
        list.classList.add('wa-relations');
        // keep evidence for the two directions distinct, even when their canvas edge is shared.
        const evidence = el(doc, 'div', 'wa-note');
        const hint = '指向关系可看贡献来源。';
        evidence.textContent = hint;
        const byRow = new Map(items.map((item, i) => [list.children[i].firstElementChild, item]));
        const indexOfRow = target => {
            const item = byRow.get(target?.closest?.('button, .wa-static'));
            evidence.textContent = !item ? hint : item.sources?.length
                ? '贡献来源：' + item.sources.map(file => `${file.diary} / ${file.name}`).join('；')
                : '没有可核对的文件贡献记录。';
            return item?.index ?? null;
        };
        list.addEventListener('pointerover', event => setRelationPreview(indexOfRow(event.target)));
        list.addEventListener('pointerleave', () => setRelationPreview(indexOfRow(doc.activeElement)));
        list.addEventListener('focusin', event => setRelationPreview(indexOfRow(event.target)));
        list.addEventListener('focusout', event => setRelationPreview(indexOfRow(event.relatedTarget)));
        const group = el(doc, 'div', 'wa-relation-group');
        group.append(list, evidence);
        return group;
    }
    function nodeList(items, render, onPick) {
        const list = el(doc, 'ul', 'wa-list');
        for (const item of items) {
            const li = el(doc, 'li');
            const canPick = onPick && item.index != null;
            const row = el(doc, canPick ? 'button' : 'div', canPick ? '' : 'wa-static');
            if (canPick) { row.type = 'button'; row.addEventListener('click', () => onPick(item)); }
            render(row, item);
            li.append(row);
            list.append(li);
        }
        return list;
    }
    const glyph = {
        entry: '<svg width="16" height="16" viewBox="0 0 16 16"><path d="M8 2 14 8 8 14 2 8Z" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>',
        direction: '<svg width="16" height="16" viewBox="0 0 16 16"><path d="M2 8H14M8 2V14" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>',
        shell: '<svg width="16" height="16" viewBox="0 0 16 16"><rect x="4.5" y="4.5" width="7" height="7" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>',
    };

    // ---------- 3D 候选透镜侧栏（完整冻结候选集、跨页筛选、1–6 编号、悬停同步预览） ----------
    let lensListHost = null;
    let lensPagerHost = null;

    function updateLensHighlightDOM() {
        if (!lensListHost || !state.lens || state.lens.type !== 'nodes') return;
        const hi = state.lens.hoverIndex;
        for (const btn of lensListHost.querySelectorAll('button[data-lens-index]')) {
            const active = hi != null && Number(btn.dataset.lensIndex) === hi;
            btn.classList.toggle('wa-lens-active', active);
        }
    }

    function updateLensListDOM() {
        const lens = state.lens;
        const f = field();
        if (!lens || lens.type !== 'nodes' || !f || !lensListHost || !lensPagerHost) return;
        const { filtered, totalPages, page, slice } = lensPageSlice(lens);
        const picked = state.selected && state.selected.kind === state.kind && state.selected.fieldRef === f ? state.selected.index : null;

        const prevBtn = el(doc, 'button', 'wa-btn', '‹ 上页');
        prevBtn.type = 'button';
        prevBtn.disabled = page <= 0;
        prevBtn.addEventListener('click', () => turnLensPage(-1));

        const info = el(doc, 'span', 'wa-lens-meta', `${page + 1} / ${totalPages} · 共 ${filtered.length} 颗`);

        const nextBtn = el(doc, 'button', 'wa-btn', '下页 ›');
        nextBtn.type = 'button';
        nextBtn.disabled = page >= totalPages - 1;
        nextBtn.addEventListener('click', () => turnLensPage(1));

        const pagerItems = [prevBtn, info, nextBtn];
        if (totalPages > 2 && page < totalPages - 1) {
            const endBtn = el(doc, 'button', 'wa-btn', '末页');
            endBtn.type = 'button';
            endBtn.addEventListener('click', () => turnLensPage(totalPages - 1 - page));
            pagerItems.push(endBtn);
        }
        lensPagerHost.replaceChildren(...pagerItems);

        if (!slice.length) {
            lensListHost.replaceChildren(el(doc, 'div', 'wa-note', '没有匹配的候选，可清空筛选条件。'));
            return;
        }
        const list = el(doc, 'ul', 'wa-list wa-lens-list');
        slice.forEach((index, pos) => {
            const li = el(doc, 'li');
            const row = el(doc, 'button', 'wa-lens-item');
            row.type = 'button';
            row.dataset.lensIndex = String(index);
            row.setAttribute('aria-pressed', String(index === picked));
            if (lens.hoverIndex === index) row.classList.add('wa-lens-active');
            row.append(
                el(doc, 'span', 'wa-lens-num', String(pos + 1)),
                el(doc, 'span', 'wa-fade', f.labels?.[index] || String(f.ids[index])),
                el(doc, 'span', 'wa-num wa-dim', `#${f.ids[index]}`)
            );
            row.addEventListener('pointerenter', () => {
                if (state.lens?.type !== 'nodes') return;
                state.lens.hoverIndex = index;
                updateLensHighlightDOM();
                schedule();
            });
            row.addEventListener('pointerleave', () => {
                if (state.lens?.type !== 'nodes') return;
                if (state.lens.hoverIndex === index) {
                    state.lens.hoverIndex = null;
                    updateLensHighlightDOM();
                    schedule();
                }
            });
            row.addEventListener('click', () => confirmLensNode(index));
            li.append(row);
            list.append(li);
        });
        lensListHost.replaceChildren(list);
    }

    function renderLensSection(f) {
        const lens = state.lens;
        if (!lens || lens.kind !== state.kind || lens.fieldRef !== f) return [];
        if (lens.type === 'galaxies') {
            const box = section(`此处有 ${lens.galaxies.length} 个重叠星系`);
            box.classList.add('wa-lens-box');
            box.append(el(doc, 'div', 'wa-note', '当前视角下多个星系投影接近，请明确选择要进入的话题团（Esc 取消）。'));
            const list = el(doc, 'ul', 'wa-list wa-lens-list');
            for (const g of lens.galaxies) {
                const li = el(doc, 'li');
                const row = el(doc, 'button', 'wa-lens-item');
                row.type = 'button';
                if (module3D) {
                    const swatch = el(doc, 'i', 'wa-swatch');
                    swatch.style.backgroundColor = module3D.groupTint(g.groupIndex, color.light, inExplore());
                    row.append(swatch);
                }
                row.append(el(doc, 'span', 'wa-fade', g.label), el(doc, 'span', 'wa-num', `${g.count} 颗`));
                row.addEventListener('click', () => enterGalaxy3D(g.groupIndex));
                li.append(row);
                list.append(li);
            }
            const actions = el(doc, 'div', 'wa-actions');
            actions.append(button('取消选择', () => closeLens(true)));
            box.append(list, actions);
            return [box];
        }

        const box = section(`候选透镜 · 共 ${lens.total} 颗（未确认）`);
        box.classList.add('wa-lens-box');
        box.append(el(doc, 'div', 'wa-note',
            `已冻结 10 px 半径内全部 ${lens.total} 颗候选（内圈 ${lens.tight} 颗），确认前不修改当前选中。按 1–6 确认，←/→ 翻页，Esc 关闭。`));
        const filterInput = el(doc, 'input', 'wa-input wa-lens-filter');
        filterInput.type = 'text';
        filterInput.placeholder = '按名称或 ID 跨页筛选全部候选';
        filterInput.setAttribute('aria-label', '按名称或 ID 跨页筛选候选');
        filterInput.spellcheck = false;
        filterInput.value = lens.filter || '';
        filterInput.addEventListener('input', () => {
            if (!state.lens || state.lens.type !== 'nodes') return;
            state.lens.filter = filterInput.value;
            state.lens.page = 0;
            state.lens.hoverIndex = null;
            updateLensListDOM();
            schedule();
        });
        lensPagerHost = el(doc, 'div', 'wa-lens-pager');
        lensListHost = el(doc, 'div', 'wa-lens-body');
        const actions = el(doc, 'div', 'wa-actions');
        actions.append(button('收起透镜', () => closeLens(true)));
        box.append(filterInput, lensPagerHost, lensListHost, actions);
        updateLensListDOM();
        return [box];
    }

    function renderExploreNavigation(f) {
        const exploreData = atlas3D?.getExploreData?.(f);
        if (!exploreData) return [];
        const gIdx = focusedGroup();
        const sIdx = focusedSector();
        if (gIdx != null && exploreData.galaxyByGroup.has(gIdx)) {
            const g = exploreData.galaxyByGroup.get(gIdx);
            if (sIdx != null && g.sectors[sIdx]) {
                const sec = g.sectors[sIdx];
                const box = section(`航区 · ${g.label} / ${sec.label}`);
                box.append(rows([['区域节点', String(sec.count)], ['星系航区数', String(g.sectors.length)]]));
                const actions = el(doc, 'div', 'wa-actions');
                actions.append(button('返回星系', () => enterGalaxy3D(gIdx)), button('回到全景', () => goHome3D()));
                box.append(actions);
                const reps = section('航区代表星入口');
                reps.append(nodeList(sec.representatives.map(i => ({ index: i, id: f.ids[i], name: f.labels[i] || String(f.ids[i]) })), (row, item) => {
                    row.append(el(doc, 'span', 'wa-fade', item.name), el(doc, 'span', 'wa-num', fixed(f.radius[item.index], 3)));
                }, item => select(state.kind, { index: item.index, id: item.id }, { center: true })));
                return [box, reps];
            }
            const box = section(`星系 · ${g.label}`);
            box.append(rows([['有效节点', String(g.count)], ['角序航区', String(g.sectors.length)]]));
            box.append(el(doc, 'div', 'wa-note', g.singleSector
                ? '此星系仅含 1 个航区，可直接点击单星或下方入口查看详情。'
                : '航区按原始角序均衡切分（仅作导航），点击任一航区拉近至单星层。'));
            const actions = el(doc, 'div', 'wa-actions');
            if (!g.singleSector && g.sectors.length) actions.append(button('进入 01 区', () => enterSector3D(gIdx, 0), true));
            actions.append(button('回到全景', () => goHome3D()));
            box.append(actions);
            if (!g.singleSector) {
                const secBox = section('航区目录');
                const list = el(doc, 'ul', 'wa-list');
                for (const sec of g.sectors) {
                    const li = el(doc, 'li');
                    const row = el(doc, 'button');
                    row.type = 'button';
                    row.append(el(doc, 'span', 'wa-fade', sec.label), el(doc, 'span', 'wa-num', `${sec.count} 颗`));
                    row.addEventListener('click', () => enterSector3D(gIdx, sec.index));
                    li.append(row);
                    list.append(li);
                }
                secBox.append(list);
                return [box, secBox];
            }
            const reps = section('星系代表星入口');
            reps.append(nodeList(g.representatives.map(i => ({ index: i, id: f.ids[i], name: f.labels[i] || String(f.ids[i]) })), (row, item) => {
                row.append(el(doc, 'span', 'wa-fade', item.name), el(doc, 'span', 'wa-num', fixed(f.radius[item.index], 3)));
            }, item => select(state.kind, { index: item.index, id: item.id }, { center: true })));
            return [box, reps];
        }
        return [];
    }

    function renderOverview(f) {
        const lensSections = renderLensSection(f);
        const exploreSections = inExplore() ? renderExploreNavigation(f) : [];
        const info = section(KIND_NAME[state.kind]);
        info.append(rows([
            ['节点', String(f.count)],
            ['话题团', String(f.groups.length)],
            state.kind === 'tag' && f.snapshot.activeTags != null ? ['未进场的 Tag', String(f.outside.length)] : [null, null],
            ['每个节点的导航边', String(f.snapshot.degree)],
        ]));
        const shells = section('各圈节点数');
        const bars = el(doc, 'div', 'wa-bars');
        const top = Math.max(1, ...f.bins);
        f.bins.forEach((count, n) => {
            const from = 0.35 + n * 0.05;
            const bar = el(doc, 'span', 'wa-bar');
            const fill = el(doc, 'i');
            fill.style.width = `${Math.round(count / top * 100)}%`;
            bar.append(fill);
            bars.append(el(doc, 'span', '', `${from.toFixed(2)}–${(from + 0.05).toFixed(2)}`), bar, el(doc, 'span', '', String(count)));
        });
        shells.append(bars);
        const sources = state.kind === 'chunk' ? directorySections(f, focusedGroup()) : [];
        const sections = [...lensSections, ...exploreSections, info, ...sources, shells];
        if (!in3D()) sections.push(markerControls(f));
        // 思维簇：只属于思维簇的节点默认不画。后端没有报告这类节点（库里没有，或者后端版本较早）时不出现这一段。
        let clusters = null;
        if (f.clusterNodes > 0) {
            clusters = section('思维簇');
            const toggle = el(doc, 'button', 'wa-toggle');
            toggle.type = 'button';
            toggle.setAttribute('aria-pressed', String(state.clusters));
            toggle.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16"><circle cx="5.5" cy="6" r="2" fill="none" stroke="currentColor" stroke-width="1.2"/><circle cx="10.5" cy="6" r="2" fill="none" stroke="currentColor" stroke-width="1.2"/><circle cx="8" cy="10.5" r="2" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>';
            toggle.append(el(doc, 'span', '', '画出思维簇的节点'), el(doc, 'span', 'wa-num', String(f.clusterNodes)));
            toggle.addEventListener('click', () => setClusters(!state.clusters));
            clusters.append(toggle);
        }
        // 话题团 / 星系完整目录：探索模式列出全部非空话题团，确保完整可达。
        const groups = section(inExplore() ? '星系目录（全部话题团）' : '话题团');
        groups.append(el(doc, 'div', 'wa-note', inExplore()
            ? '点击星系飞入该团，进入航区后再点选单星；Esc 回退镜头，Home 复位。'
            : in3D()
                ? '拖动旋转，Shift 拖动平移，滚轮缩放。点团名聚焦，再点一次复位。'
                : '点团名或外弧展开，再点一次收起。'));
        const focused = focusedGroup();
        const order = f.groups.map((group, index) => ({ group, index })).sort((a, b) => b.group.count - a.group.count);
        const shown = inExplore() ? order.filter(item => item.group.count > 0) : order.slice(0, 24);
        if (focused != null && !shown.some(item => item.index === focused) && f.groups[focused]) {
            shown.push({ group: f.groups[focused], index: focused });
        }
        const groupList = el(doc, 'ul', 'wa-list');
        for (const item of shown) {
            const li = el(doc, 'li');
            const row = el(doc, 'button');
            row.type = 'button';
            row.setAttribute('aria-pressed', String(item.index === focused));
            if (in3D() && module3D) {
                const swatch = el(doc, 'i', 'wa-swatch');
                swatch.style.backgroundColor = module3D.groupTint(item.index, color.light, inExplore());
                row.append(swatch);
            }
            row.append(el(doc, 'span', 'wa-fade', item.group.label || '未命名'), el(doc, 'span', 'wa-num', String(item.group.count)));
            row.addEventListener('click', () => toggleFocus(item.index));
            li.append(row);
            groupList.append(li);
        }
        groups.append(groupList);
        if (order.length > shown.length) groups.append(el(doc, 'div', 'wa-more', `只列出节点最多的 ${shown.length} 个，共 ${order.length} 个。`));
        const origin = section('数据');
        const check = f.distanceCheck;
        origin.append(rows([
            ['快照', f.snapshot.current ? '当前一代' : '不是当前生效的一代'],
            ['向量维数', String(f.snapshot.dimension)],
            ['距离函数自检', check && check.ok ? `${check.identical} 个格点逐位相同` : '未通过，查询视图停用'],
        ]));
        replaceSide(...sections, ...(clusters ? [clusters] : []), groups, origin);
    }

    function markerControls(f) {
        const marks = section('标记');
        for (const [key, name, count] of [['entry', '入口', f.entries], ['direction', '方向地标', f.directions], ['shell', '分圈地标', f.shells]]) {
            const toggle = el(doc, 'button', 'wa-toggle');
            toggle.type = 'button';
            toggle.setAttribute('aria-pressed', String(state.marks[key]));
            toggle.innerHTML = glyph[key];
            toggle.append(el(doc, 'span', '', name), el(doc, 'span', 'wa-num', String(count)));
            toggle.addEventListener('click', () => { state.marks[key] = !state.marks[key]; renderSide(); schedule(); });
            marks.append(toggle);
        }
        if (state.kind === 'tag') marks.append(el(doc, 'div', 'wa-note', '点的大小分三档，入度分位越高越大。'));
        return marks;
    }

    function openDirectory(diary) {
        requestToken++;
        clearSlowTimer();
        closeLens(false);
        rememberSelection();
        holdSelection = null;
        state.view = 'panorama';
        state.directory = diary;
        state.selected = null;
        state.detail = null;
        state.nearby = null;
        renderHead();
        renderSide();
        schedule();
    }

    function directoryList(caption, sources) {
        const box = section(caption);
        const list = el(doc, 'ul', 'wa-list');
        for (const { diary, count } of sources) {
            const li = el(doc, 'li');
            const row = el(doc, 'button');
            row.type = 'button';
            row.addEventListener('click', () => openDirectory(diary));
            row.append(el(doc, 'span', 'wa-fade', diary), el(doc, 'span', 'wa-num', String(count)));
            li.append(row);
            list.append(li);
        }
        box.append(list);
        return box;
    }

    function directorySections(f, group = null) {
        if (!f.directories) return [];
        const sections = [];
        const sources = group == null ? null : f.groups[group]?.sources;
        if (sources) {
            const box = directoryList(`团内来源（${sources.length} 个目录）`, sources);
            box.append(el(doc, 'div', 'wa-note', '片段按近邻关系聚合；点来源可浏览该目录在场内的全部片段。'));
            sections.push(box);
        }
        const all = [...f.directories].map(([diary, indices]) => ({ diary, count: indices.length }))
            .sort((a, b) => b.count - a.count || a.diary.localeCompare(b.diary));
        sections.push(directoryList(`来源目录（${all.length}）`, all));
        return sections;
    }

    function renderDirectory(f) {
        const indices = f.directories.get(state.directory) || [];
        const info = section('来源目录');
        info.append(el(doc, 'div', 'wa-name', state.directory), rows([['场内片段', String(indices.length)]]));
        info.append(button('返回全景概览', () => { state.directory = null; renderSide(); schedule(); }));
        const fragments = section('日记片段');
        fragments.append(nodeList(indices.map(index => ({ index, id: f.ids[index] })), (row, item) => {
            row.append(el(doc, 'span', 'wa-fade', f.labels[item.index]));
        }, item => select('chunk', item, { center: 'always' })));
        replaceSide(info, fragments);
    }

    /** 上一次点下去的地方不止一个节点时的候选表；没有就返回空数组，方便直接展开进 replaceChildren。 */
    function candidates(f) {
        const near = state.nearby;
        if (!near || near.kind !== state.kind) return [];
        const picked = state.selected && state.selected.kind === state.kind ? state.selected.index : null;
        const box = section(`点的这一处有 ${near.total} 个节点`);
        const list = el(doc, 'ul', 'wa-list');
        for (const index of near.indices) {
            const li = el(doc, 'li');
            const row = el(doc, 'button');
            row.type = 'button';
            row.setAttribute('aria-pressed', String(index === picked));
            row.append(el(doc, 'span', 'wa-fade', f.labels[index]), el(doc, 'span', 'wa-num', fixed(f.radius[index], 3)));
            row.addEventListener('click', () => select(state.kind, { index, id: f.ids[index] }, { keepNearby: true, center: in3D() }));
            li.append(row);
            list.append(li);
        }
        box.append(list);
        if (near.total > near.indices.length) box.append(el(doc, 'div', 'wa-more',
            `只列出离得最近的 ${near.indices.length} 个。` + (in3D() ? '旋转或放大后再点会更准。' : '放大，或展开所在的话题团，再点会更准。')));
        return [box];
    }
    /** 选中节点后的那个按钮：展开它所在的话题团，或者收起。只在全景图里有。 */
    function focusButton(group) {
        if (state.view !== 'panorama') return [];
        const open = focusedGroup() === group;
        const buttons = [];
        if (in3D()) buttons.push(button('聚焦节点', () => reveal(state.selected.index, true)));
        if (field().groups[group]) {
            const label = in3D() ? (open ? '显示全部话题团' : '聚焦话题团') : (open ? '收起话题团' : '展开所在话题团');
            buttons.push(button(label, () => toggleFocus(group)));
        }
        return buttons;
    }

    function renderTag(d, f) {
        const lensSections = renderLensSection(f);
        const headBox = section('TAG');
        headBox.append(el(doc, 'div', 'wa-name', d.name));
        if (!d.inField) {
            headBox.append(el(doc, 'div', 'wa-sub', '未进入双曲场（有详情、无场内坐标）'));
            headBox.append(el(doc, 'div', 'wa-note', REASON[d.reason] || '没有残差记录，或不在 River 网络的节点表里。'));
            const outActions = el(doc, 'div', 'wa-actions');
            outActions.append(button('返回总览', () => clearSelection()));
            if (state.crossOrigin && state.crossOrigin.fromKind !== state.kind) {
                outActions.append(button(`返回${KIND_NAME[state.crossOrigin.fromKind]}`, () => returnCrossOrigin()));
            }
            headBox.append(outActions);
            replaceSide(...lensSections, headBox, ...candidates(f), fragments(d));
            return;
        }
        const group = f.groups[d.group];
        headBox.append(rows([
            ['半径', fixed(d.radius, 4)],
            ['入度分位', fixed(d.quantile, 3)],
            ['残差比', fixed(d.residual, 3)],
            ['话题团', group ? `${group.label}（${group.count}）` : null],
            d.flags & FLAG_ENTRY ? ['角色', '入口'] : d.flags & FLAG_DIRECTION ? ['角色', '方向地标'] : [null, null],
        ]));
        const actions = el(doc, 'div', 'wa-actions');
        actions.append(button('以此为查询', () => runQuery(d.id), true), ...focusButton(d.group));
        if (state.view === 'query') actions.append(button('回到全景', () => returnToPanorama(d.index)));
        if (state.crossOrigin && state.crossOrigin.fromKind !== state.kind) {
            actions.append(button(`返回${KIND_NAME[state.crossOrigin.fromKind]}`, () => returnCrossOrigin()));
        }
        actions.append(button('返回总览', () => clearSelection()));
        headBox.append(actions);

        const lines = section('连线');
        const seg = el(doc, 'div', 'wa-seg');
        segment(seg, [['river', '共现'], ['navigation', '导航'], ['none', '不画']], state.lines, value => { state.lines = value; renderSide(); schedule(); });
        lines.append(seg);
        const jump = item => select('tag', { index: item.index, id: item.id }, { center: in3D() });
        if (state.lines === 'river') {
            if (!d.river) {
                lines.append(el(doc, 'div', 'wa-note', '这个 Tag 不在 River 网络里。'));
            } else {
                lines.append(el(doc, 'div', 'wa-note', in3D()
                    ? '连线越亮，共现越强；虫洞/跨星系以强调色区分；线长不表示强弱。' : '越粗亮，表示相对当前节点的其他连线越强；线长不表示强弱。'));
                if (in3D()) {
                    const summary = activeLinks(f, { for3D: true });
                    if (summary.total > RIVER_DEFAULT_LIMIT) {
                        const toggleRow = el(doc, 'div', 'wa-river-limit');
                        const shownCount = state.showAllRiver ? summary.total : Math.min(RIVER_DEFAULT_LIMIT, summary.total);
                        toggleRow.append(el(doc, 'span', 'wa-note', `已显示 ${shownCount} / ${summary.total}`),
                            button(state.showAllRiver ? '仅显示前 8 条' : '展开全部', () => {
                                state.showAllRiver = !state.showAllRiver;
                                renderSide();
                                schedule();
                            }));
                        lines.append(toggleRow);
                    }
                }
                const render = (row, item) => {
                    row.append(el(doc, 'span', 'wa-fade', item.name));
                    if (item.wormhole) row.append(el(doc, 'span', 'wa-num wa-dim', '虫洞'));
                    if (item.index == null) row.append(el(doc, 'span', 'wa-num wa-dim', item.stale ? '已过期' : '未进场'));
                    row.append(el(doc, 'span', 'wa-num', fixed(item.weight, 3)));
                };
                lines.append(el(doc, 'div', 'wa-more', `指向它的 ${d.river.incoming.length} 条`), relationList(d.river.incoming, render, jump));
                lines.append(el(doc, 'div', 'wa-more', `它指向的 ${d.river.outgoing.length} 条`), relationList(d.river.outgoing, render, jump));
            }
        } else if (state.lines === 'navigation') {
            const items = (d.navigation ?? []).filter(i => hasNode(f, i)).map(index => ({ index, id: f.ids[index], name: f.labels[index] }));
            lines.append(el(doc, 'div', 'wa-more', `检索时从它能走到的 ${items.length} 个（保持接口原序）`));
            lines.append(nodeList(items, (row, item) => {
                row.append(el(doc, 'span', 'wa-fade', item.name), el(doc, 'span', 'wa-num', fixed(f.radius[item.index], 3)));
            }, jump));
        }
        replaceSide(...lensSections, headBox, ...candidates(f), lines, fragments(d));
    }

    function fragments(d) {
        const box = section(`带此 Tag 的日记片段（${d.chunks.total}）`);
        if (!d.chunks.rows.length) { box.append(el(doc, 'div', 'wa-note', '没有。')); return box; }
        box.append(nodeList(d.chunks.rows, (row, item) => {
            row.classList.add('wa-stack');
            row.append(el(doc, 'span', '', `${item.diary} · ${String(item.path || '').split(/[\\/]/).pop()}`), el(doc, 'span', 'wa-excerpt', item.text));
        }, item => crossJump('chunk', item)));
        if (d.chunks.total > d.chunks.rows.length) box.append(el(doc, 'div', 'wa-more', `只列出最近的 ${d.chunks.rows.length} 条。`));
        return box;
    }

    function renderChunk(d, f) {
        const lensSections = renderLensSection(f);
        const headBox = section('日记片段');
        headBox.append(el(doc, 'div', 'wa-name', `${d.diary} · ${String(d.path || '').split(/[\\/]/).pop()}`));
        if (!d.inField) {
            headBox.append(el(doc, 'div', 'wa-sub', '未进入双曲场（有详情、无场内坐标）'));
            const outActions = el(doc, 'div', 'wa-actions');
            outActions.append(button('返回总览', () => clearSelection()));
            if (state.crossOrigin && state.crossOrigin.fromKind !== state.kind) {
                outActions.append(button(`返回${KIND_NAME[state.crossOrigin.fromKind]}`, () => returnCrossOrigin()));
            }
            headBox.append(outActions);
        } else {
            const group = f.groups[d.group];
            headBox.append(rows([['来源目录', d.diary], ['半径', fixed(d.radius, 4)], ['话题团', group ? `${group.label}（${group.count}）` : null]]));
            const actions = el(doc, 'div', 'wa-actions');
            actions.append(button('以此为查询', () => runQuery(d.id), true), ...focusButton(d.group));
            if (state.view === 'query') actions.append(button('回到全景', () => returnToPanorama(d.index)));
            if (state.crossOrigin && state.crossOrigin.fromKind !== state.kind) {
                actions.append(button(`返回${KIND_NAME[state.crossOrigin.fromKind]}`, () => returnCrossOrigin()));
            }
            actions.append(button('返回总览', () => clearSelection()));
            headBox.append(actions);
        }
        const text = section('正文');
        text.append(el(doc, 'div', 'wa-text', d.text));
        const tags = section(`它的 Tag（${d.tags.length}）`);
        tags.append(nodeList(d.tags, (row, item) => {
            row.append(el(doc, 'span', 'wa-fade', item.name));
            if (item.index == null) row.append(el(doc, 'span', 'wa-num wa-dim', '未进场'));
        }, item => crossJump('tag', item)));
        const sources = d.inField && f.groups[d.group]?.sources;
        replaceSide(...lensSections, headBox, ...candidates(f), ...(sources ? [directoryList(`团内来源（${sources.length} 个目录）`, sources)] : []), text, tags);
    }

    function drawInset(target, f, q) {
        const ratio = win.devicePixelRatio || 1;
        const width = target.clientWidth || 300;
        const height = 150;
        target.width = Math.round(width * ratio);
        target.height = Math.round(height * ratio);
        const ctx = target.getContext('2d');
        ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
        const cx = width / 2;
        const cy = height - 22;
        const scale = Math.min((width - 60) / 2, height - 40) / f.radiusRange[1];
        const [inner, outer] = f.radiusRange;
        const [from, to] = queryWindow();
        const wedge = (a0, a1, fill) => {
            ctx.beginPath();
            ctx.arc(cx, cy, outer * scale, -a1 * Math.PI / 180, -a0 * Math.PI / 180);
            ctx.arc(cx, cy, inner * scale, -a0 * Math.PI / 180, -a1 * Math.PI / 180, true);
            ctx.closePath();
            ctx.fillStyle = fill;
            ctx.fill();
        };
        ctx.globalAlpha = 0.16;
        wedge(q.thetaMin, q.thetaMax, color.text2);
        ctx.globalAlpha = 0.9;
        wedge(from, to, color.terra);
        ctx.globalAlpha = 1;
        ctx.strokeStyle = color.line;
        ctx.lineWidth = 1;
        for (const r of [inner, outer]) {
            ctx.beginPath();
            ctx.arc(cx, cy, r * scale, Math.PI, 0);
            ctx.stroke();
        }
        ctx.beginPath();
        ctx.moveTo(cx - outer * scale, cy);
        ctx.lineTo(cx - inner * scale, cy);
        ctx.moveTo(cx + inner * scale, cy);
        ctx.lineTo(cx + outer * scale, cy);
        ctx.stroke();
        ctx.fillStyle = color.text;
        diamond(ctx, cx + q.query.radius * scale, cy, 4.5);
        ctx.fill();
        ctx.font = font(11);
        ctx.fillStyle = color.text3;
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';
        ctx.fillText('0°', cx + outer * scale + 6, cy);
        ctx.textAlign = 'right';
        ctx.fillText('180°', cx - outer * scale - 6, cy);
        ctx.textAlign = 'center';
        ctx.fillText('查询', cx + q.query.radius * scale, cy + 13);
    }

    function renderQuerySide(f, q) {
        const picked = state.selected && state.selected.kind === state.kind ? state.selected.index : null;
        const fromMessage = q.query.message != null;
        const projection = section('投影');
        const choices = el(doc, 'div', 'wa-seg');
        const supported = f.geometry && f.distanceCheck?.ok;
        segment(choices, [['plot', '坐标图'], ['metric', '黎曼切片', !supported]],
            q.metricMode ? 'metric' : 'plot', mode => {
                if (mode === 'metric' && f.chart === undefined) f.chart = metricChart(f.geometry, f.radiusRange);
                q.metricMode = mode === 'metric' && Boolean(f.chart);
                renderHead(); renderSide(); schedule();
            });
        projection.append(choices);
        if (!supported) projection.append(el(doc, 'div', 'wa-note', '此快照缺少受支持的度规或距离自检未通过。'));
        const headBox = section(fromMessage ? '查询 · 对话消息' : '查询');
        headBox.append(el(doc, 'div', fromMessage ? 'wa-text' : 'wa-name', q.query.label));
        const radiusNote = q.query.radiusFrom === 'default' ? '（取常见值）' : q.query.radiusFrom === 'rule' ? '（按片段的规则算出）' : '';
        headBox.append(rows([['查询半径', `${fixed(q.query.radius, 4)}${radiusNote}`], ['全场夹角范围', `${fixed(q.thetaMin, 1)}°–${fixed(q.thetaMax, 1)}°`]]));
        // 节点很多的库：后端先用压缩向量粗算全场，只对最近的一批精算。哪些名次是精确的，在这里说清楚。
        if (q.exact && q.exact.all === false) {
            headBox.append(el(doc, 'div', 'wa-note', `这个场的节点较多：全场的夹角先用压缩向量粗算，最近的 ${q.exact.refined} 个再用原始向量精算。`
                + `按距离的前 ${q.exact.distanceRank} 名、按余弦的前 ${q.exact.cosineRank} 名与全部精算的结果一致；更靠后的节点位置有约万分之几的偏差。`));
        }
        const actions = el(doc, 'div', 'wa-actions');
        if (picked != null && picked !== q.query.index) actions.append(button('以选中的节点为查询', () => runQuery(f.ids[picked]), true));
        actions.append(button('回到全景', () => returnToPanorama(state.dimension === '3d' ? picked : null)));
        headBox.append(actions);

        const where = section('这一段在半圆上的位置');
        const inset = el(doc, 'canvas', 'wa-inset');
        where.append(inset);

        const near = section('最近的');
        const seg = el(doc, 'div', 'wa-seg');
        segment(seg, [5, 10, 20, 40].map(n => [n, `${n} 条`]), state.k, value => { state.k = value; renderSide(); schedule(); });
        near.append(seg);
        const legend = el(doc, 'div', 'wa-legend');
        legend.innerHTML = `<span><svg width="12" height="12"><circle cx="6" cy="6" r="4.6" fill="var(--wa-terra)"/></svg>两种排法都在前 ${state.k}</span>`
            + `<span><svg width="14" height="14"><path d="M7 .5 13.5 7 7 13.5 .5 7Z" fill="var(--wa-terra-hi)"/></svg>因半径被提前</span>`
            + `<span><svg width="12" height="12"><circle cx="6" cy="6" r="4.4" fill="none" stroke="var(--wa-umber)" stroke-width="1.5"/></svg>因半径被挤出</span>`;
        near.append(legend);
        const table = el(doc, 'table', 'wa-table');
        table.innerHTML = '<colgroup><col class="wa-c-rank"><col><col class="wa-c-num"><col class="wa-c-num"><col class="wa-c-num"><col class="wa-c-move"></colgroup>'
            + '<thead><tr><th>#</th><th>名称</th><th>距离</th><th>余弦</th><th>半径</th><th>余弦名次</th></tr></thead>';
        const bodyRows = el(doc, 'tbody');
        const addRow = (i, rankText) => {
            const tr = el(doc, 'tr');
            tr.dataset.index = String(i);
            if (i === picked) tr.dataset.picked = 'true';
            const move = q.cosineRank[i] - q.distanceRank[i];
            const moveCell = el(doc, 'td', move > 0 ? 'wa-up' : move < 0 ? 'wa-down' : 'wa-dim',
                move > 0 ? `${q.cosineRank[i]} ↑${move}` : move < 0 ? `${q.cosineRank[i]} ↓${-move}` : String(q.cosineRank[i]));
            tr.append(el(doc, 'td', 'wa-dim', rankText), el(doc, 'td', '', f.labels[i]), el(doc, 'td', '', fixed(q.distance[i], 3)),
                el(doc, 'td', '', fixed(Math.cos(q.theta[i] * Math.PI / 180), 3)), el(doc, 'td', '', fixed(f.radius[i], 3)), moveCell);
            tr.addEventListener('click', () => select(state.kind, { index: i, id: f.ids[i] }));
            bodyRows.append(tr);
        };
        q.byDistance.slice(0, state.k).forEach((i, n) => addRow(i, String(n + 1)));
        table.append(bodyRows);
        near.append(table);

        const pushed = q.byCosine.slice(0, state.k).filter(i => q.distanceRank[i] > state.k);
        const out = section(`只按余弦会进前 ${state.k}、按双曲距离被挤出的（${pushed.length}）`);
        if (pushed.length) {
            const table2 = el(doc, 'table', 'wa-table');
            table2.innerHTML = table.querySelector('colgroup').outerHTML;
            const body2 = el(doc, 'tbody');
            table2.append(body2);
            const keep = bodyRows;
            pushed.forEach(i => {
                addRow(i, String(q.distanceRank[i]));
                body2.append(keep.lastChild);
            });
            out.append(table2);
        } else {
            out.append(el(doc, 'div', 'wa-note', '没有，两种排法的前几名相同。'));
        }
        replaceSide(headBox, projection, where, near, out, ...(state.messages ? [messagePicker()] : []));
        drawInset(inset, f, q);
    }

    // 对话消息的挑选框：建一次一直用，重画右侧栏时输入的字和光标不丢。
    let picker = null, pickerTimer = 0;
    function messagePicker() {
        if (picker) return picker;
        const box = section('换一条对话消息来查');
        const input = el(doc, 'input', 'wa-input');
        input.type = 'text';
        input.placeholder = '查找对话消息';
        input.spellcheck = false;
        const note = el(doc, 'div', 'wa-note');
        const list = el(doc, 'ul', 'wa-list');
        box.append(input, note, list);
        const two = value => String(value).padStart(2, '0');
        const stamp = at => { const d = new Date(at); return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`; };
        let token = 0;
        const load = async () => {
            const mine = ++token;
            try {
                const text = input.value.trim();
                const data = await source.get(text ? `/messages?q=${encodeURIComponent(text)}` : '/messages');
                if (mine !== token || disposed) return;
                note.textContent = data.rows.length ? '' : '没有找到';
                list.replaceChildren(...data.rows.map(row => {
                    const li = el(doc, 'li');
                    const item = el(doc, 'button', 'wa-stack');
                    item.type = 'button';
                    item.append(el(doc, 'span', 'wa-num wa-dim', stamp(row.at)), el(doc, 'span', 'wa-excerpt', row.text));
                    item.addEventListener('click', () => runQuery({ message: row.hash }));
                    li.append(item);
                    return li;
                }));
            } catch (error) {
                if (mine !== token || disposed) return;
                note.textContent = error.message;
                list.replaceChildren();
            }
        };
        input.addEventListener('input', () => { win.clearTimeout(pickerTimer); pickerTimer = win.setTimeout(load, 250); });
        load();
        picker = box;
        return box;
    }

    /** 右侧栏顶上“回到上一个节点”的那一行；这个场里没有离开过的节点就没有。 */
    function recoveryRow() {
        const previous = recent[state.kind][0];
        if (!previous || !field()) return null;
        const row = el(doc, 'div', 'wa-recover');
        const back = el(doc, 'button', 'wa-recover-btn');
        back.type = 'button';
        back.innerHTML = '<svg class="wa-recover-ico" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M7.5 2.5 4 6l3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';
        back.append(el(doc, 'span', 'wa-recover-tag', shownSelection() ? '上一节点' : '恢复选中'),
            el(doc, 'span', 'wa-fade wa-recover-name', previous.label));
        back.addEventListener('click', restorePrevious);
        row.append(back);
        return row;
    }

    /** 右侧栏换内容都走这里。查询结果在显示时，点选节点只是重排同一页，滚动位置保持不动。 */
    function replaceSide(...contents) {
        const keepScroll = state.view === 'query' && Boolean(query());
        const top = side.scrollTop;
        side.toggleAttribute('data-query-results', keepScroll);
        const recovery = recoveryRow();
        if (recovery) contents.unshift(recovery);
        side.replaceChildren(...contents);
        if (keepScroll) side.scrollTop = top;
    }

    function renderSide() {
        if (replay) return;         // 回放用的实例没有右侧栏
        setRelationPreview(null);
        const f = field();
        if (!f || (!f.count && !state.selected)) { replaceSide(); return; }
        if (state.kind === 'chunk' && state.view === 'panorama' && state.directory && f.directories) { renderDirectory(f); return; }
        if (state.view === 'query' && query()) { renderQuerySide(f, query()); return; }
        const shown = in3D() ? state.selected : shownSelection();
        if (state.view === 'query' && (!shown || shown.kind !== state.kind)) {
            const hint = section('查询');
            hint.append(el(doc, 'div', 'wa-note', state.messages
                ? '在全景图里点选一个节点再按“以此为查询”，或者在下面选一条对话消息。'
                : '先在全景图里点选一个节点，再按“以此为查询”。'));
            replaceSide(hint, ...(state.messages ? [messagePicker()] : []));
            return;
        }
        if (!shown || shown.kind !== state.kind) { renderOverview(f); return; }
        const d = state.detail;
        if (!d) { replaceSide(...renderLensSection(f), el(doc, 'div', 'wa-note', '正在读取'), ...candidates(f)); return; }
        if (d.failed) { replaceSide(...renderLensSection(f), el(doc, 'div', 'wa-note', d.failed), ...candidates(f)); return; }
        if (d.kind === 'tag') renderTag(d, f); else renderChunk(d, f);
    }

    // ---------- 接线 ----------
    // 图上的字是画上去的：网页字体按字分块加载，每到一块就重画一次，不然先画出来的还是后备字体。
    const onFontsLoaded = () => {
        // 字体换了，量过的名称宽度作废。
        for (const f of Object.values(state.fields)) f.labelWidth.fill(0);
        atlas3D?.clearTextCache?.();
        schedule();
    };
    doc.fonts?.addEventListener?.('loadingdone', onFontsLoaded);
    const observer = new win.ResizeObserver(resize);
    observer.observe(stage);
    doc.addEventListener('visibilitychange', onVisibility);
    win.addEventListener('resize', resize);
    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    // 已经按着一个键时，再按第二个键不一定再派发 pointerdown，所以拉框途中的右键从 mousedown 里认。
    canvas.addEventListener('mousedown', cancelBox);
    // 全景图里右键用来平移，不弹出菜单。
    canvas.addEventListener('contextmenu', event => { if (state.view === 'panorama') event.preventDefault(); });
    canvas.addEventListener('pointercancel', clearDrag);
    // 指针捕获丢了而键还按着时，拖动照旧（指针还在图上，事件照常到）；键已经松开才收场。
    canvas.addEventListener('lostpointercapture', event => { if (!event.buttons) clearDrag(event); });
    win.addEventListener('blur', stopGestures);
    canvas.addEventListener('pointerleave', dropHover);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    mini.addEventListener('pointerdown', onMiniDown);
    mini.addEventListener('pointermove', onMiniMove);
    mini.addEventListener('pointerup', clearMiniDrag);
    mini.addEventListener('pointercancel', clearMiniDrag);
    mini.addEventListener('lostpointercapture', clearMiniDrag);
    mini.addEventListener('wheel', onMiniWheel, { passive: false });
    reset.addEventListener('click', onReset);
    const stepZoom3D = factor => {
        if (!in3D()) return;
        const prevMeta = historyMeta();
        if (closeLens(false)) { renderNav3D(); renderSide(); }
        const nextZoom = Math.max(0.6, Math.min(80, last3DMeta.zoom * factor));
        command3D = { zoomTo: nextZoom, recordHistory: true, historyMeta: prevMeta };
        schedule();
    };
    zoomMinus.addEventListener('click', () => stepZoom3D(1 / 1.65));
    zoomPlus.addEventListener('click', () => stepZoom3D(1.65));
    zoomReset.addEventListener('click', () => goHome3D());
    zoomRange.addEventListener('input', () => {
        if (!in3D() || !atlas3D) return;
        const prevMeta = historyMeta();
        if (closeLens(false)) { renderNav3D(); renderSide(); }
        atlas3D.setZoomImmediate(2 ** (Number(zoomRange.value) / 100), prevMeta);
        schedule();
    });
    searchInput.addEventListener('input', renderSearch);
    searchInput.addEventListener('focus', () => {
        if (searchList.hidden && searchInput.value.trim()) renderSearch();
    });
    search.addEventListener('focusout', event => {
        if (event.relatedTarget && !search.contains(event.relatedTarget)) searchList.hidden = true;
    });
    search.addEventListener('keydown', event => {
        // 输入法提交时可能只带 229，不能把选字当成选择节点。
        if (event.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            searchList.hidden = true;
            event.target.blur();
            return;
        }
        if (event.target !== searchInput || searchList.hidden || !matches.length) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const next = activeMatch + (event.key === 'ArrowDown' ? 1 : -1);
            highlightMatch(Math.max(0, Math.min(matches.length - 1, next)));
            searchList.children[activeMatch].scrollIntoView({ block: 'nearest' });
        } else if (event.key === 'Enter') {
            event.preventDefault();
            pickMatch(matches[activeMatch]);
        }
    });
    const onDocumentDown = event => { if (!search.contains(event.target)) searchList.hidden = true; };
    const onKeyDown = event => {
        if (disposed || event.metaKey || event.ctrlKey || event.altKey) return;
        const key = event.key;
        const target = event.target;
        const inInput = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
        if (key === 'Escape') {
            if (!searchList.hidden) {
                event.preventDefault();
                searchList.hidden = true;
                searchInput.blur();
                return;
            }
            if (inInput && target.classList?.contains('wa-lens-filter') && target.value) {
                event.preventDefault();
                target.value = '';
                target.dispatchEvent(new win.Event('input'));
                return;
            }
            if (in3D()) {
                event.preventDefault();
                goBack3D();
            }
            return;
        }
        if (inInput || !in3D()) return;
        if (key === '/') {
            event.preventDefault();
            searchInput.focus();
            searchInput.select();
            return;
        }
        if (key === 'Home') {
            event.preventDefault();
            goHome3D();
            return;
        }
        if (key === '+' || key === '=' || key === '-') {
            event.preventDefault();
            stepZoom3D(key === '-' ? 1 / 1.65 : 1.65);
            return;
        }
        if (state.lens?.type === 'nodes') {
            if (key === 'ArrowLeft') {
                event.preventDefault();
                turnLensPage(-1);
                return;
            }
            if (key === 'ArrowRight') {
                event.preventDefault();
                turnLensPage(1);
                return;
            }
            if (/^[1-6]$/.test(key)) {
                event.preventDefault();
                const { slice } = lensPageSlice(state.lens);
                const pickedIdx = slice[Number(key) - 1];
                if (pickedIdx != null) confirmLensNode(pickedIdx);
            }
            return;
        }
        if (key.startsWith('Arrow') && atlas3D) {
            event.preventDefault();
            const dYaw = key === 'ArrowLeft' ? -0.14 : key === 'ArrowRight' ? 0.14 : 0;
            const dPitch = key === 'ArrowUp' ? -0.14 : key === 'ArrowDown' ? 0.14 : 0;
            if (dYaw || dPitch) {
                atlas3D.nudgeRotate(dYaw, dPitch, historyMeta(), !event.repeat);
                schedule();
            }
        }
    };
    doc.addEventListener('pointerdown', onDocumentDown);
    doc.addEventListener('keydown', onKeyDown);
    resize();
    const startup = start();

    return {
        refreshTheme() {
            if (disposed) return;
            color = readColors();
            replayTint = null;
            miniBase = null;
            if (in3D()) {
                const filterFocused = doc.activeElement?.classList?.contains('wa-lens-filter');
                const selStart = filterFocused ? doc.activeElement.selectionStart : null;
                const selEnd = filterFocused ? doc.activeElement.selectionEnd : null;
                renderSide();
                if (filterFocused) {
                    const nextFilter = side.querySelector('.wa-lens-filter');
                    if (nextFilter) {
                        nextFilter.focus();
                        if (selStart != null && selEnd != null) nextFilter.setSelectionRange(selStart, selEnd);
                    }
                }
            }
            const inset = side.querySelector('.wa-inset');
            if (inset && field() && query()) drawInset(inset, field(), query());
            schedule();
        },
        ...(options.replayPanel ? {
            /** 进回放前浏览停在哪里：播放器从这个镜头滑到回放的画面。 */
            getBrowseState() {
                const cam = state.view === 'panorama' && field() ? camera() : null;
                return { kind: state.kind, view: state.view, camera: cam ? { x: cam.x, y: cam.y, scale: cam.scale } : null };
            },
            /** 回放播放时浏览的图和右侧栏让出位置（仍占着格子，样式在 replay.css），复位交给播放器，查找停用；退出回放时恢复。 */
            setBrowseVisible(visible) {
                body.toggleAttribute('data-replay-playing', !visible);
                for (const node of [plotColumn, side]) {
                    node.inert = !visible;
                    node.setAttribute('aria-hidden', String(!visible));
                }
                searchInput.disabled = !visible;
                reset.disabled = !visible && !options.onReplayReset;
                if (!visible) {
                    searchList.hidden = true;
                    atlas3D?.cancelFlight?.();
                    atlas3D?.hide();
                    nav3D.hidden = true;
                    bottom3D.hidden = true;
                } else {
                    renderHead();
                    schedule();
                }
            },
        } : {}),
        ...(replay ? {
            /** 播放器每一帧叫一次：{ to, points, labels, trails, shade, timing, … }，null 是只画底图。 */
            setReplayFrame(value) { replayFrame = value; schedule(); },
            /** 把镜头交还回放：回到整圈。 */
            releaseCamera() {
                const cam = state.camera[state.kind];
                if (cam) cam.touched = false;
                schedule();
            },
        } : {}),
        dispose() {
            if (disposed) return;
            disposed = true;
            requestToken++;
            querying = null;
            cancelPrewarm();
            clearSlowTimer();
            win.clearTimeout(transientTimer);
            win.clearTimeout(pickerTimer);
            doc.removeEventListener('visibilitychange', onVisibility);
            win.removeEventListener('resize', resize);
            atlas3D?.dispose();
            atlas3D = links3D = command3D = null;
            if (frame) win.cancelAnimationFrame(frame);
            if (hoverFrame) win.cancelAnimationFrame(hoverFrame);
            stopGestures();
            win.removeEventListener('blur', stopGestures);
            observer.disconnect();
            doc.fonts?.removeEventListener?.('loadingdone', onFontsLoaded);
            doc.removeEventListener('pointerdown', onDocumentDown);
            doc.removeEventListener('keydown', onKeyDown);
            root.remove();
        },
        /** 冒烟与测试用：不等下一帧立刻重画；默认 settle=true 将动画/飞行推至终态，传 settle=false 与 now 可采样飞行中间帧。 */
        flush: (opts = {}) => {
            if (frame) { win.cancelAnimationFrame(frame); frame = 0; }
            const settle = opts.settle !== false;
            if (!in3D() && settle && field()?.motion) field().motion.start = -1e9;
            if (in3D()) nextDrawOptions = { settleFlight: settle, now: opts.now };
            draw();
        },
        /** 自动核对和冒烟脚本读这个。 */
        inspect: () => {
            const lensInfo = state.lens?.type === 'nodes'
                ? (() => {
                    const { filtered, totalPages, page, slice } = lensPageSlice(state.lens);
                    return {
                        type: 'nodes',
                        total: state.lens.total,
                        tight: state.lens.tight,
                        filtered: filtered.length,
                        page: page + 1,
                        pages: totalPages,
                        items: slice.slice(),
                        hoverIndex: state.lens.hoverIndex,
                    };
                })()
                : state.lens?.type === 'galaxies'
                    ? { type: 'galaxies', total: state.lens.galaxies.length, groups: state.lens.galaxies.map(g => g.groupIndex) }
                    : null;
            return {
                kind: state.kind, view: state.view, dimension: state.dimension, submode: state.submode3D,
                selected: state.selected ? { kind: state.selected.kind, index: state.selected.index, id: state.selected.id, outside: state.selected.outside } : null,
                nodesOnScreen: hitCount, k: state.k, hover, hoverGroup,
                sample: hitCount ? { index: hitIndex[hitCount >> 1], x: hitX[hitCount >> 1], y: hitY[hitCount >> 1] } : null,
                focus: focusedGroup(), focusSector: focusedSector(), mini: !mini.hidden,
                nearby: state.nearby ? state.nearby.total : 0,
                lens: lensInfo,
                crossOrigin: state.crossOrigin ? { fromKind: state.crossOrigin.fromKind, fromId: state.crossOrigin.fromSelected.id } : null,
                groupLabels: groupBoxes.map(item => ({ index: item.index, x: (item.box[0] + item.box[2]) / 2, y: (item.box[1] + item.box[3]) / 2 })),
                camera: state.view === 'panorama' && !in3D() && field()?.count ? { ...camera() } : null,
                ...(in3D() ? atlas3D?.inspect() : null),
                query: query() ? { id: query().query.id, top: query().byDistance.slice(0, state.k).map(i => field().ids[i]) } : null,
            };
        },
        /** 冒烟脚本用：节点现在画在画面上的哪里。 */
        positionOf: index => {
            if (in3D()) return atlas3D?.positionOf(index) ?? null;
            const f = field();
            if (!f || !hasNode(f, index)) return null;
            const cam = camera();
            return { x: cam.x + f.wx[index] * cam.scale, y: cam.y + f.wy[index] * cam.scale };
        },
        focus: setFocus,
        enterGalaxy: groupIndex => enterGalaxy3D(groupIndex),
        enterSector: (groupIndex, sectorIndex) => enterSector3D(groupIndex, sectorIndex),
        goBack: () => goBack3D(),
        goHome: () => goHome3D(),
        switchSubmode,
        select: (kind, id) => {
            const f = state.fields[kind];
            const index = f?.ids?.indexOf(id) ?? -1;
            return select(kind, { index: index < 0 ? null : index, id }, { center: true });
        },
        runQuery,
    };
}
