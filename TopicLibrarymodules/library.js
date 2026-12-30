'use strict';
const $ = id => document.getElementById(id);
const names = { ready: '可用', empty: '空摘要', missing: '尚无摘要', invalid: '摘要需重建',
    stale: '待更新', preview: '临时预览（未写入摘要）', 'history-missing': '无历史文件', 'read-error': '读取失败' };
let owners = [];
let userAvatar;
const agentById = new Map();
const agentByName = new Map();
let categories = [];
let categoryEpoch = 0;
let categoryBusy = false;
let categoryReady = false;
const sameOwner = (a, b) => a?.itemType === b?.itemType && a?.itemId === b?.itemId;
let page = 1;
let queryEpoch = 0;
let previewEpoch = 0;
const scope = () => owners[Number($('owner').value)];
let sortPreferences;
let selected = new Set();
let moveSource = null;
let moveBusy = false;
let archiveBusy = false;
let archiveViewEpoch = 0;
const singleSelection = () => selected.size === 1 ? selected.values().next().value : null;
let pageIds = [];
let committedRequest = null;
let job;
let lastFinished;
let lastCardRefresh = 0;
let batchBusy = false;
let batchEpoch = 0;
let jevJob;
let jevBusy = false;
let jevEpoch = 0;
let jevRequest;
let jevCardVersion;
let jevError = '';
function order() {
    const key = `${scope().itemType}:${scope().itemId}`;
    const saved = new Map(sortPreferences?.overrides ?? []);
    const current = sortPreferences?.current === key;
    let pins = [];
    try { pins = current ? sortPreferences.pins : JSON.parse(saved.get(`vcp.topicPins.${key}`) || '[]'); }
    catch { /* ignore invalid stored slots */ }
    const followed = current ? sortPreferences.mode : saved.get(`vcp.topicManual.${key}`) === '1' ? 'manual' : sortPreferences?.preferred;
    return { pins: Array.isArray(pins) ? pins : [],
        sortMode: $('sort').value === 'follow' ? followed || 'created' : $('sort').value };
}
function node(tag, text, className) {
    const element = document.createElement(tag);
    if (text != null) element.textContent = text;
    if (className) element.className = className;
    return element;
}
function statusBadge(status) {
    const badge = node('small', names[status] ?? status, 'status-badge');
    if (status) badge.dataset.status = status;
    return badge;
}
function displayOutlineText(text) {
    if (!text.includes('<')) return text;
    return text.replace(/<img\b(?:"[^"]*"|'[^']*'|[^'">])*?>/gi, tag => {
        const tokens = /\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
        for (const [, attribute, double, single, bare] of tag.matchAll(tokens)) {
            if (attribute.toLowerCase() !== 'src') continue;
            const parts = (double ?? single ?? bare ?? '').split(/[?#]/, 1)[0].split('/');
            const decode = part => { try { return decodeURIComponent(part); } catch { return part; } };
            if (!decode(parts.at(-2) ?? '').includes('表情包')) return tag;
            const filename = decode(parts.at(-1) ?? '').replace(/\.[a-z\d]+$/i, '').trim();
            return filename ? `[表情:${filename}]` : tag;
        }
        return tag;
    });
}
function floor(row, full) {
    const agent = row.role === 'assistant'
        ? (agentById.get(row.speakerId) ?? (row.speaker ? agentByName.get(row.speaker) : scope()?.itemType === 'agent' ? scope() : null))
        : null;
    const speaker = row.speaker || agent?.name || (row.role === 'user' ? '用户' : 'AI');
    const line = node(full ? 'div' : 'span', null, 'floor');
    const initial = Array.from(speaker)[0];
    const avatar = node('span', initial, 'avatar');
    const url = row.role === 'user' ? userAvatar : agent?.avatar;
    if (url) {
        const image = node('img');
        image.alt = '';
        image.src = url;
        image.loading = 'lazy';
        image.addEventListener('error', () => { avatar.textContent = initial; }, { once: true });
        avatar.replaceChildren(image);
    }
    avatar.title = speaker;
    avatar.setAttribute('role', 'img');
    avatar.setAttribute('aria-label', speaker);
    line.append(avatar, node('span', displayOutlineText(row.text), 'floor-text'));
    return line;
}
async function openPreview(item) {
    const token = ++previewEpoch;
    $('preview-title').textContent = item.title || '未命名话题';
    $('preview').textContent = '读取摘要…';
    if (!$('reader').open) $('reader').showModal?.();
    $('preview').scrollTop = 0;
    try {
        const result = await window.topicLibrary.preview({ ...scope(), location: $('location').value, topicId: item.id });
        if (token !== previewEpoch) return;
        const statusRow = node('div', null, 'reader-status-row');
        statusRow.append(statusBadge(result.status));
        $('preview').replaceChildren(statusRow, ...result.rows.filter(row => row.text.trim()).map(row => floor(row, true)));
    } catch (error) { if (token === previewEpoch) $('preview').textContent = error.message; }
}
$('reader').addEventListener('close', () => { if (!$('reader').open) { previewEpoch++; $('preview').replaceChildren(); } });
function card(item) {
    const button = node('button', null, 'card');
    button.type = 'button';

    const header = node('span', null, 'card-header');
    header.append(node('strong', item.title || '未命名话题'));

    const meta = node('span', null, 'card-meta');
    meta.append(statusBadge(item.status));

    const category = categories.find(row => row.id === item.categoryId);
    if (category) {
        const badge = node('small', null, 'category-badge');
        const dot = node('span', null, 'category-dot');
        dot.setAttribute('aria-hidden', 'true');
        if (/^#[\da-f]{6}$/i.test(category.color)) dot.style.backgroundColor = category.color;
        badge.append(dot, node('span', category.name));
        meta.append(badge);
    } else if (item.categoryId == null && item.jevUnmatched) {
        const badge = node('small', 'JEV 判无匹配', 'category-badge category-badge-unmatched');
        badge.title = 'JEV 已审阅摘要并判为不属于当前已有分类';
        meta.append(badge);
    }

    header.append(meta);
    button.append(header);

    if (item.rows?.length) {
        const floors = node('span', null, 'card-floors');
        floors.append(...item.rows.map(row => floor(row, false)));
        button.append(floors);
    }

    button.addEventListener('click', () => void openPreview(item));
    const wrapper = node('div', null, 'card-row');
    const check = node('input');
    check.type = 'checkbox';
    check.dataset.topic = item.id;
    check.checked = selected.has(item.id);
    check.setAttribute('aria-label', `选择 ${item.title || '未命名话题'}`);
    check.addEventListener('change', () => {
        if (check.checked) selected.add(item.id);
        else selected.delete(item.id);
        refreshSelection();
    });
    wrapper.append(check, button);
    return wrapper;
}
function refreshSelection() {
    for (const checkbox of $('cards').querySelectorAll('input[data-topic]')) checkbox.checked = selected.has(checkbox.dataset.topic);
    $('selection-count').textContent = `已选 ${selected.size} 个话题`;
    $('clear-selection').disabled = !selected.size;
    const archive = $('location').value === 'archive';
    $('archive-move').textContent = archive ? '恢复已选' : '归档已选';
    $('archive-move').disabled = !selected.size || archiveBusy || !window.topicLibrary.moveArchive;
    $('archive-purge').hidden = !archive;
    $('archive-purge').disabled = !archive || $('archive-move').disabled;
    $('sort').disabled = archive;
    $('generate').disabled = archive || !selected.size || batchBusy || ['running', 'paused'].includes(job?.state);
    $('select-page').disabled = $('select-all').disabled = !pageIds.length;
    const disabled = !categoryReady || categoryBusy;
    $('category-save').disabled = disabled;
    $('marker-migrate').disabled = $('marker-rollback').disabled = disabled;
    const editing = $('category-edit').value;
    const mergingInto = $('category-merge-target').value;
    $('category-remove').disabled = disabled || !editing;
    $('category-merge').disabled = disabled || !editing || !mergingInto || editing === mergingInto;
    $('category-assign').disabled = disabled || !selected.size;
    const manual = !archive && committedRequest?.sortMode === 'manual';
    const choice = singleSelection();
    $('order-controls').hidden = !manual;
    $('mark-source').disabled = !choice || moveBusy;
    $('move-before').disabled = $('move-after').disabled = !choice || !moveSource || choice === moveSource.id || moveBusy;
    $('order-source').textContent = moveSource ? `移动源：${moveSource.title}` : '';
    $('jev-preview').disabled = archive || jevBusy || !selected.size || ['running', 'paused'].includes(jevJob?.state);
}
function dateBoundary(value, nextDay = false) {
    if (!value) return undefined;
    const date = new Date(`${value}T00:00:00`);
    if (nextDay) date.setDate(date.getDate() + 1);
    return date.getTime();
}
async function load(quiet = false, refreshOrder = false, options = {}) {
    if (!scope()) return;
    const { targetPage = page, anchorPagination = false } = options;
    const fallbackPage = committedRequest?.page ?? page;
    if (anchorPagination) page = targetPage;
    const token = ++queryEpoch;
    if (!quiet) {
        previewEpoch++;
        if ($('reader').open) $('reader').close();
        $('preview-title').textContent = '楼层摘要';
        $('preview').replaceChildren();
        $('cards').replaceChildren();
        $('status').textContent = '正在读取…';
        $('page').textContent = '';
        $('previous').disabled = $('next').disabled = true;
        committedRequest = null;
        pageIds = [];
        refreshSelection();
    }
    const pageSize = Number($('page-size').value);
    const request = quiet && committedRequest ? { ...committedRequest, page: targetPage, ...(refreshOrder ? order() : {}) } : {
        ...scope(), page: targetPage, pageSize, search: $('search').value, ...order(), status: $('state').value || undefined,
        location: $('location').value, historySearch: $('search-history').checked,
        categoryIds: selectedCategories(),
        fromTime: dateBoundary($('date-from').value), untilTime: dateBoundary($('date-until').value, true),
    };
    try {
        const result = await window.topicLibrary.query(request);
        if (token !== queryEpoch) return;
        page = result.page;
        committedRequest = { ...request, page };
        pageIds = result.items.map(item => item.id);
        const last = Math.max(1, Math.ceil(result.total / request.pageSize));
        $('status').textContent = result.total ? `共 ${result.total} 个话题` : '没有匹配的话题';
        const pagination = anchorPagination ? document.querySelector('.pagination') : null;
        const scroller = document.body;
        const scrollBefore = scroller.scrollTop;
        const anchorTop = pagination && scrollBefore > 0 ? pagination.getBoundingClientRect().top : null;
        $('cards').replaceChildren(...result.items.map(card));
        if (anchorTop !== null) {
            const delta = pagination.getBoundingClientRect().top - anchorTop;
            if (Math.abs(delta) >= 0.5) scroller.scrollTop += delta;
        }
        $('page').textContent = `${page} / ${last}`;
        $('previous').disabled = page === 1;
        $('next').disabled = page === last;
        refreshSelection();
    } catch (error) {
        if (token === queryEpoch) {
            if (anchorPagination) page = fallbackPage;
            $('status').textContent = error.message;
        }
    }
}
function turnPage(nextPage) {
    if (nextPage < 1) return;
    void load(true, false, { targetPage: nextPage, anchorPagination: true });
}
async function moveArchive(purge = false) {
    const owner = scope();
    const location = $('location').value;
    const topicIds = [...selected];
    const selection = selected;
    if (!owner || !topicIds.length || archiveBusy || (purge && location !== 'archive')) return;
    const action = purge ? 'purge' : location === 'archive' ? 'restore' : 'archive';
    const verb = purge ? '永久删除' : action === 'archive' ? '归档' : '恢复';
    const prompt = purge ? '永久删除不可恢复。是否检查所选话题？' : `${verb} ${topicIds.length} 个话题？此操作不删除聊天记录。`;
    if (!window.confirm(prompt)) return;
    archiveBusy = true;
    const viewEpoch = archiveViewEpoch;
    $('archive-result').textContent = `正在${verb}…`;
    refreshSelection();
    const stillHere = () => viewEpoch === archiveViewEpoch && sameOwner(owner, scope()) && location === $('location').value;
    try {
        const request = { itemType: owner.itemType, itemId: owner.itemId, action, topicIds };
        if (purge) {
            const review = await window.topicLibrary.moveArchive({ ...request, action: 'purge-preview' });
            if (!stillHere()) return;
            if (review.unavailable) throw new Error('当前运行环境未启用归档搬移');
            if (!window.confirm(`确认永久删除 ${review.count} 个已归档话题？其中 ${review.protectedCount} 个有防删锁，将跳过。未锁定话题的历史和摘要无法恢复。`)) {
                $('archive-result').textContent = '';
                return;
            }
            request.confirmation = review.confirmation;
        }
        const { results, unavailable } = await window.topicLibrary.moveArchive(request);
        if (!stillHere()) return;
        if (unavailable) throw new Error('当前运行环境未启用归档搬移');
        const failed = results.filter(row => !row.success);
        if (selected === selection) for (const row of results) if (row.success) selected.delete(row.topicId);
        const explanation = [...new Set(failed.map(row => row.error))].join('；');
        $('archive-result').textContent = `${verb}成功 ${results.length - failed.length} 项，未完成 ${failed.length} 项${explanation ? `：${explanation}` : ''}`;
        void load();
    } catch (error) { if (stillHere()) $('archive-result').textContent = error.message; }
    finally { archiveBusy = false; refreshSelection(); }
}
$('archive-move').addEventListener('click', () => void moveArchive());
$('archive-purge').addEventListener('click', () => void moveArchive(true));
let distributionEpoch = 0;
const formatCount = new Intl.NumberFormat('zh-CN');
async function readDistribution(clear = false) {
    const owner = scope();
    if (!owner || !window.topicLibrary.categoryDistribution) return;
    const location = $('location').value;
    const epoch = ++distributionEpoch;
    const status = $('distribution-scope');
    const bar = $('distribution-bar');
    const legend = $('distribution-legend');
    const range = location === 'archive' ? '已归档' : '活跃话题';
    if (clear) {
        status.textContent = `${range} · 读取中…`;
        bar.replaceChildren();
        legend.replaceChildren();
    }
    try {
        const { total, rows } = await window.topicLibrary.categoryDistribution({ ...owner, location });
        if (epoch !== distributionEpoch) return;
        const segments = [], chips = [];
        for (const { name, count, color } of rows) {
            const paint = /^#[\da-f]{6}$/i.test(color) ? color : '#858d9c';
            if (count > 0) {
                const segment = node('span', null, 'distribution-segment');
                segment.style.flexGrow = count;
                segment.style.backgroundColor = paint;
                segment.title = `${name}：${formatCount.format(count)} 条`;
                segments.push(segment);
            }
            const chip = node('li', null, 'distribution-chip');
            const dot = node('span', null, 'category-filter-swatch');
            dot.setAttribute('aria-hidden', 'true');
            dot.style.backgroundColor = paint;
            chip.append(dot, node('span', name), node('span', formatCount.format(count), 'distribution-count'));
            chips.push(chip);
        }
        bar.style.setProperty('--distribution-gaps', Math.max(1, segments.length - 1));
        bar.replaceChildren(...segments);
        legend.replaceChildren(...chips);
        status.textContent = `${range} · 全部 ${formatCount.format(total)} 条`;
    } catch (error) {
        if (epoch !== distributionEpoch) return;
        status.textContent = `${range} · ${clear ? '统计不可用' : '刷新失败（保留上次统计）'}`;
        console.warn('[TopicLibrary] Failed to read category distribution:', error);
    }
}
function reset(clear = false) { if (clear) selected.clear(); page = 1; void load(); }
$('filters').addEventListener('submit', e => { e.preventDefault(); reset(true); });
for (const id of ['state', 'category-filter', 'search-history']) $(id).addEventListener('change', () => reset(true));
function resetArchiveView() {
    archiveViewEpoch++;
    $('archive-result').textContent = '';
    moveSource = null;
}
for (const id of ['date-from', 'date-until']) $(id).addEventListener('change', () => reset(true));
$('location').addEventListener('change', () => {
    $('date-basis').textContent = $('location').value === 'archive' ? '归档日期' : '创建日期';
    resetArchiveView(); reset(true);
    void readDistribution(true);
});
$('owner').addEventListener('change', () => {
    resetArchiveView();
    setCategories([], false);

    clearCategoryChecks();
    $('category-status').textContent = '';
    reset(true);
    void readCategories();
    void readDistribution(true);
});
for (const id of ['sort', 'page-size']) $(id).addEventListener('change', () => reset());
$('select-page').addEventListener('click', () => { pageIds.forEach(id => selected.add(id)); refreshSelection(); });
$('clear-selection').addEventListener('click', () => { selected.clear(); refreshSelection(); });
$('select-all').addEventListener('click', async () => {
    const request = committedRequest;
    if (!request) return;
    $('select-all').disabled = true;
    try {
        const ids = await window.topicLibrary.select(request);
        if (request !== committedRequest) return;
        selected = new Set(ids);
    } catch (error) { if (request === committedRequest) $('status').textContent = error.message; }
    finally { refreshSelection(); }
});

$('mark-source').addEventListener('click', () => {
    const id = singleSelection();
    if (!id || !committedRequest || committedRequest.sortMode !== 'manual') return;
    const row = [...$('cards').children].find(element => element.querySelector('[data-topic]')?.dataset.topic === id);
    moveSource = { id, title: row?.querySelector('strong')?.textContent || id };
    selected.clear();
    refreshSelection();
});
async function moveRelative(side) {
    const owner = scope();
    const anchorId = singleSelection();
    if (!owner || !moveSource || !anchorId || moveBusy || committedRequest?.sortMode !== 'manual') return;
    const source = moveSource;
    moveBusy = true;
    refreshSelection();
    try {
        await window.topicLibrary.reorder({ ...owner, sourceId: source.id, anchorId, side });
        if (sameOwner(owner, scope()) && moveSource === source) {
            moveSource = null;
            await load(true);
        }
    } catch (error) { if (sameOwner(owner, scope())) $('status').textContent = error.message; }
    finally { moveBusy = false; refreshSelection(); }
}
$('move-before').addEventListener('click', () => void moveRelative('before'));
$('move-after').addEventListener('click', () => void moveRelative('after'));

function categoryEditor() {
    const row = categories.find(entry => entry.id === $('category-edit').value);
    $('category-name').value = row?.name ?? '';
    $('category-color').value = row?.color ?? '#6e9ceb';
    refreshSelection();
}
function selectedCategories() {
    return [...$('category-filter-choices').querySelectorAll('input:checked')].map(input => input.value || null);
}
function syncClearCategoryFilter() {
    $('category-filter-clear').disabled = selectedCategories().length === 0;
}
function clearCategoryChecks() {
    for (const input of $('category-filter-choices').querySelectorAll('input:checked')) input.checked = false;
    syncClearCategoryFilter();
}
$('category-filter').addEventListener('change', syncClearCategoryFilter);
$('category-filter-clear').addEventListener('click', () => {
    clearCategoryChecks();
    $('category-filter-choices').querySelector('input')?.focus();
    reset(true);
});
function setCategories(list, ready = true) {
    const picked = new Set(selectedCategories());
    const container = $('category-filter-choices');
    const focused = container.contains(document.activeElement) ? document.activeElement.value : undefined;
    const choices = [{ id: null, name: '未分类' }, ...list];
    container.replaceChildren(...choices.map(({ id, name, color }) => {
        const label = node('label');
        const input = node('input');
        input.type = 'checkbox';
        input.value = id ?? '';
        input.checked = picked.has(id);
        label.append(input);
        if (/^#[\da-f]{6}$/i.test(color)) {
            const swatch = node('span', null, 'category-filter-swatch');
            swatch.setAttribute('aria-hidden', 'true');
            swatch.style.backgroundColor = color;
            label.append(swatch);
        }
        label.append(node('span', name));
        return label;
    }));
    if (focused !== undefined) {
        const inputs = [...container.querySelectorAll('input')];
        (inputs.find(input => input.value === focused) ?? inputs[0])?.focus({ preventScroll: true });
    }
    categories = list;
    categoryReady = ready;
    syncClearCategoryFilter();
    for (const key of ['category-edit', 'category-merge-target']) {
        const select = $(key);
        const previous = new Set([...select.selectedOptions].map(option => option.value));
        select.querySelectorAll('[data-category]').forEach(option => option.remove());
        for (const row of list) {
            const option = node('option', row.name);
            option.dataset.category = '';
            option.value = row.id;
            select.append(option);
        }
        select.value = [...select.options].find(option => previous.has(option.value))?.value ?? '';
    }
    categoryEditor();
}
async function readCategories() {
    if (!scope()) return;
    const epoch = ++categoryEpoch;
    try {
        const list = await window.topicLibrary.categories(scope());
        if (epoch !== categoryEpoch) return;
        const selectedCount = selectedCategories().length;
        setCategories(list);
        if (selectedCount !== selectedCategories().length) reset(true);
        else void load(true);
    } catch (error) {
        if (epoch === categoryEpoch) $('category-status').textContent = error.message;
    }
}
async function changeCategory(action, data) {
    if (!scope() || categoryBusy || !categoryReady) return;
    const owner = scope();
    const epoch = categoryEpoch;
    categoryBusy = true;
    refreshSelection();
    try {
        const list = await window.topicLibrary.changeCategory({ ...owner, ...data, action });
        if (!sameOwner(owner, scope()) || epoch !== categoryEpoch) return;
        setCategories(list);
        $('category-status').textContent = '分类已保存';
        void readDistribution();
        void load();
    } catch (error) {
        if (sameOwner(owner, scope()) && epoch === categoryEpoch) $('category-status').textContent = error.message;
    } finally { categoryBusy = false; refreshSelection(); }
}
$('category-edit').addEventListener('change', categoryEditor);
$('category-form').addEventListener('submit', event => {
    event.preventDefault();
    const categoryId = $('category-edit').value;
    void changeCategory(categoryId ? 'edit' : 'create', { categoryId, name: $('category-name').value, color: $('category-color').value });
});
$('category-merge-target').addEventListener('change', refreshSelection);
function confirmCategoryRemap(action) {
    const from = categories.find(row => row.id === $('category-edit').value);
    const to = action === 'merge' ? categories.find(row => row.id === $('category-merge-target').value) : null;
    if (!from || (action === 'merge' && (!to || to.id === from.id))) return;
    const expectedCount = from.count;
    const count = Number.isSafeInteger(expectedCount) ? `这会影响 ${expectedCount} 个话题（含已归档）。` : '';
    const prompt = to ? `将「${from.name}」合并到「${to.name}」？` : `删除「${from.name}」？关联话题将变为未分类。`;
    if (window.confirm(`${prompt}${count}历史和备注不会删除。`)) {
        void changeCategory(action, { categoryId: from.id, targetCategoryId: to?.id, expectedCount });
    }
}
$('category-remove').addEventListener('click', () => confirmCategoryRemap('remove'));
$('category-merge').addEventListener('click', () => confirmCategoryRemap('merge'));
$('category-assign').addEventListener('click', () => {
    if (!selected.size) return;
    const categoryId = $('category-edit').value || null;
    if (categoryId || window.confirm(`清除已选 ${selected.size} 个话题的分类？`)) {
        void changeCategory('assign', { categoryId, topicIds: [...selected], location: $('location').value });
    }
});

async function migrateMarkers(action) {
    const owner = scope();
    if (!owner || !categoryReady || categoryBusy) return;
    const epoch = categoryEpoch;
    const stillHere = () => sameOwner(owner, scope()) && epoch === categoryEpoch;
    categoryBusy = true;
    refreshSelection();
    try {
        const preview = await window.topicLibrary.migrationPreview(owner);
        if (!stillHere()) return;
        const status = $('category-status');
        if (action === 'apply') {
            const skipped = `仅颜色 ${preview.colorOnly} 项，存在歧义或无法映射 ${preview.ambiguous} 项：保持原样。`;
            const total = preview.proposals.reduce((sum, row) => sum + row.count, 0);
            status.textContent = `可迁移 ${total} 项。${skipped}`;
            if (!total || preview.canRollback) {
                if (total) status.textContent += ' 已有迁移备份，不能叠加。';
                return;
            }
            const list = preview.proposals.map(row => `${row.name}（${row.color}）：${row.count} 项`).join('\n');
            if (!window.confirm(`迁移 ${total} 个话题的旧标记？\n${list}\n${skipped}\n旧标记、备注和防删锁不会改动。`)) return;
        } else {
            if (!preview.canRollback) { status.textContent = '此归属没有可回退的迁移'; return; }
            if (!window.confirm('回退本归属的旧标记迁移？存在后续分类编辑时将拒绝自动回退。')) return;
        }
        const result = await window.topicLibrary.migrationChange({ ...owner, action, token: preview.token });
        if (!stillHere()) return;
        setCategories(result);
        status.textContent = action === 'apply' ? '旧标记已迁移并保留回退备份' : '旧标记迁移已回退';
        void readDistribution();
        void load();
    } catch (error) { if (stillHere()) $('category-status').textContent = error.message; }
    finally { categoryBusy = false; refreshSelection(); }
}
$('marker-migrate').addEventListener('click', () => void migrateMarkers('apply'));
$('marker-rollback').addEventListener('click', () => void migrateMarkers('rollback'));

function showJob(next) {
    job = next;
    refreshSelection();
    const section = $('batch-section');
    if (section) section.dataset.state = job?.state ?? '';
    for (const [action, visible] of Object.entries({ cancel: ['running', 'paused'].includes(job?.state),
        resume: job?.state === 'paused', retry: !!job?.counts?.failed && ['finished', 'canceled'].includes(job?.state),
        acknowledge: job?.state === 'finished' })) $(`batch-${action}`).hidden = !visible;
    if (!job) {
        $('batch-status').textContent = '';
        $('failures').replaceChildren();
        return;
    }
    const states = { running: '运行中', paused: '待恢复', finished: '完成', canceled: '已取消' };
    const { pending, done, failed, skipped } = job.counts;
    const owner = owners.find(x => x.itemType === job.scope.itemType && x.itemId === job.scope.itemId);
    $('batch-status').textContent = `${owner?.name || job.scope.itemId} · ${states[job.state]}：已生成 ${done} ／跳过 ${skipped} ／失败 ${failed} ／剩余 ${pending}${job.error ? ` · ${job.error}` : ''}`;
    $('failures').replaceChildren(...job.failures.map(item => node('li', `${item.topicId}：${item.error}`)));
    const marker = `${job.id}:${job.state}:${done}:${skipped}:${failed}`;
    if (marker !== lastFinished && (job.state !== 'running' || Date.now() - lastCardRefresh >= 1800)) {
        lastFinished = marker;
        lastCardRefresh = Date.now();
        if (committedRequest?.itemType === job.scope.itemType && committedRequest.itemId === job.scope.itemId) void load(true);
    }
}
async function runBatch(action) {
    if (batchBusy) return;
    batchBusy = true;
    batchEpoch++;
    $('batch-acknowledge').disabled = true;
    refreshSelection();
    try { showJob(await action()); }
    catch (error) { $('batch-status').textContent = error.message; }
    finally { batchBusy = false; $('batch-acknowledge').disabled = false; refreshSelection(); }
}
$('generate').addEventListener('click', () => void runBatch(() => window.topicLibrary.startBatch({ ...scope(), topicIds: [...selected] })));
const taskActions = ['cancel', 'resume', 'retry', 'acknowledge'];
for (const action of taskActions) {
    $(`batch-${action}`).addEventListener('click', () => void runBatch(() => window.topicLibrary.controlBatch({ id: job?.id, action })));
}
async function pollJob() {
    const epoch = batchEpoch;
    try {
        if (batchBusy) return;
        const next = await window.topicLibrary.batchStatus();
        if (epoch === batchEpoch) showJob(next);
    } catch (error) { if (epoch === batchEpoch) $('batch-status').textContent = error.message; }
    finally { setTimeout(pollJob, 900); }
}
$('previous').addEventListener('click', () => turnPage(page - 1));

function showClassification(next) {
    jevJob = next;
    const section = $('jev-section');
    if (section) section.dataset.state = next?.state ?? '';
    for (const [action, visible] of Object.entries({ cancel: ['running', 'paused'].includes(next?.state),
        resume: next?.state === 'paused', retry: !next?.draining && !!next?.counts?.failed && ['finished', 'canceled'].includes(next?.state),
        acknowledge: next?.state === 'finished' })) {
        $(`jev-${action}`).hidden = !visible;
        $(`jev-${action}`).disabled = jevBusy;
    }
    const version = next && `${next.id}:${next.counts.done}`;
    if (version && version !== jevCardVersion && sameOwner(next.scope, scope())) void load(true);
    jevCardVersion = version;
    const states = { running: '运行中', paused: '待恢复', finished: '完成', canceled: '已取消' };
    const classified = next?.counts?.classified ?? next?.counts?.done ?? 0;
    const unmatched = next?.counts?.unmatched ?? 0;
    $('jev-status').textContent = jevError || (next ? `JEV ${next.draining ? '正在停止' : states[next.state] ?? next.state}：归入分类 ${classified}，判为无匹配 ${unmatched}，待处理 ${next.counts.pending}，跳过 ${next.counts.skipped}，失败 ${next.counts.failed}${next.failures[0] ? `（${next.failures[0].error}）` : ''}` : '');
    refreshSelection();
}
async function runClassification(action) {
    if (jevBusy) return;
    jevBusy = true;
    jevEpoch++;
    $('jev-acknowledge').disabled = true;
    jevError = '';
    refreshSelection();
    try { await action(); }
    catch (error) { jevError = error.message; }
    finally { jevBusy = false; showClassification(jevJob); }
}
$('jev-preview').addEventListener('click', () => void runClassification(async () => {
    const owner = scope();
    const request = { itemType: owner.itemType, itemId: owner.itemId, topicIds: [...selected], overwrite: $('jev-overwrite').checked };
    const data = await window.topicLibrary.classificationPreview(request);
    if (!sameOwner(owner, scope())) return;
    const { ready, needsOutline, empty, classified, missing } = data.counts;
    const unmatchedHint = data.previouslyUnmatched ? `（其中 ${data.previouslyUnmatched} 项曾判无匹配）` : '';
    $('jev-counts').textContent = `就绪 ${ready}；待补 ${needsOutline}${unmatchedHint}；空摘要 ${empty}；已分类跳过 ${classified}；无历史 ${missing}`;
    $('jev-options').textContent = `候选：${data.options.join('、')}、不属于以上分类`;
    $('jev-samples').replaceChildren(...data.samples.map(sample => {
        const detail = node('details');
        detail.append(node('summary', '查看实际发送摘要示例'), node('p', sample, 'floor-text'));
        return detail;
    }));
    $('jev-ready').disabled = !ready;
    $('jev-fill').disabled = !ready && !needsOutline;
    jevRequest = { ...request, token: data.token };
    $('jev-dialog').returnValue = 'cancel';
    $('jev-dialog').showModal();
}));
$('jev-dialog').addEventListener('close', () => {
    const mode = $('jev-dialog').returnValue;
    const request = jevRequest;
    jevRequest = null;
    if (!request || !['ready', 'fill'].includes(mode) || !sameOwner(request, scope())) return;
    const concurrency = $('jev-concurrency').valueAsNumber;
    void runClassification(async () => { jevJob = await window.topicLibrary.startClassification({ ...request, mode, concurrency }); });
});
for (const action of taskActions) {
    $(`jev-${action}`).addEventListener('click', () => void runClassification(async () => {
        jevJob = await window.topicLibrary.controlClassification({ id: jevJob?.id, action });
    }));
}
async function pollClassification() {
    const epoch = jevEpoch;
    try {
        if (jevBusy) return;
        const next = await window.topicLibrary.classificationStatus();
        if (epoch === jevEpoch) showClassification(next);
    } catch (error) { if (epoch === jevEpoch) $('jev-status').textContent = error.message; }
    finally { setTimeout(pollClassification, 950); }
}
$('next').addEventListener('click', () => turnPage(page + 1));
(async () => {
    const applyTheme = mode => {
        if (mode !== 'light' && mode !== 'dark') return false;
        document.body.classList.toggle('light-theme', mode === 'light');
        return true;
    };
    const applyFontScale = scale => {
        if (scale !== 'small' && scale !== 'normal' && scale !== 'large') return false;
        document.documentElement.dataset.vcpFontScale = scale;
        return true;
    };
    const api = window.topicLibrary;
    if (!api) return;
    if (api.isMac) document.body.classList.add('mac-titlebar');
    const initialParams = new URLSearchParams(window.location.search);
    applyTheme(initialParams.get('theme'));
    applyFontScale(initialParams.get('fontScale'));
    let themeUpdated = false;
    let fontScaleUpdated = false;
    api.onThemeUpdated?.(mode => { if (applyTheme(mode)) themeUpdated = true; });
    api.onThemeStylesheetUpdated?.(revision => {
        if (Number.isSafeInteger(revision) && revision > 0) $('topic-theme').href = `../styles/themes.css?v=${revision}`;
    });
    api.onFontScaleUpdated?.(scale => { if (applyFontScale(scale)) fontScaleUpdated = true; });
    try {
        const data = await api.owners();
        if (!themeUpdated) applyTheme(data.themeMode);
        if (!fontScaleUpdated) applyFontScale(data.fontScale);
        owners = data.owners;
        userAvatar = data.userAvatar;
        for (const owner of owners) {
            if (owner.itemType !== 'agent') continue;
            agentById.set(owner.itemId, owner);
            agentByName.set(owner.name, agentByName.has(owner.name) ? null : owner);
        }
        sortPreferences = data.sortPreferences;
        window.topicLibrary.onSortChanged(value => {
            sortPreferences = value;
            if (scope() && $('location').value === 'active') void load(true, true);
        });
        window.topicLibrary.onOwnerChanged(change => {
            if (!sameOwner(change, scope())) return;
            if (change.kind === 'category' && !categoryBusy) {
                void readCategories();
                void readDistribution();
            }
            if (['archive', 'restore', 'purge'].includes(change.kind) ||
                (change.kind === 'classification-activity' && !change.active && $('location').value === 'active')) {
                void readDistribution();
            }
            if (change.kind === 'order' && !moveBusy) void load(true);
        });
        for (const [index, owner] of owners.entries()) {
            const option = node('option', `${owner.name} · ${owner.itemType === 'agent' ? 'Agent' : '群聊'}`);
            option.value = index;
            $('owner').append(option);
        }
        const initial = owners.findIndex(owner => owner.itemType === data.initialScope?.itemType && owner.itemId === data.initialScope?.itemId);
        if (initial >= 0) $('owner').value = initial;
        if (owners.length) { setCategories([], false); void readDistribution(true); await load(); void readCategories(); }
        else $('status').textContent = '没有可浏览的 Agent 或群聊';
        void pollJob();
        void pollClassification();
    } catch (error) { $('status').textContent = error.message; }
})();