export function mountNewsPanel(host, api, floating = false, openNewsUrl) {
    const doc = host.ownerDocument;
    const make = (tag, text, cls) => {
        const node = doc.createElement(tag);
        if (cls) node.className = cls;
        if (text) node.textContent = text;
        return node;
    };
    const panel = make('section', '', 'news-panel');
    const head = make('div', '', 'news-head');
    const status = make('small');
    status.setAttribute('role', 'status');
    const refresh = make('button', '刷新');
    head.append(make('strong', '今日热榜'), refresh);
    if (!floating) {
        const pop = make('button', '浮窗 ↗');
        pop.addEventListener('click', async () => {
            try {
                if ((await api.desktopLaunchVchatApp('open-news-window'))?.success) return;
            } catch { /* surface the failure below */ }
            status.textContent = '浮窗打开失败';
        });
        head.append(pop);
    }
    const filters = make('div', '', 'news-filters');
    const section = make('select');
    section.setAttribute('aria-label', '新闻分区');
    const search = make('input');
    search.type = 'search';
    search.placeholder = '搜索标题或来源';
    search.setAttribute('aria-label', search.placeholder);
    filters.append(section, search);
    const list = make('div', '', 'news-list');
    panel.append(head, filters, status, list);
    host.replaceChildren(panel);
    let rows = [], stamp = '', disposed = false, error = '';
    const visited = new Set();
    function show() {
        const term = search.value.trim().toLowerCase();
        const matches = rows.filter(row => (!section.value || row.source === section.value) &&
            (!term || row.key.includes(term)));
        const count = matches.length ? `${matches.length} 条` : rows.length ? '没有匹配的新闻' : '暂无新闻';
        status.textContent = [error, stamp && `${stamp} 读取`, stamp && count].filter(Boolean).join(' · ');
        list.replaceChildren();
        list.scrollTop = 0;
        let offset = 0;
        const more = make('button', '加载更多', 'news-more');
        function append() {
            more.remove();
            const fragment = doc.createDocumentFragment();
            for (const row of matches.slice(offset, offset + 48)) {
                const link = make('button', '', 'news-story');
                link.title = `打开原文 · ${new URL(row.url).hostname}`;
                link.classList.toggle('is-read', visited.has(row.url));
                link.append(make('small', `${row.source}  ·  #${row.rank}`), make('span', row.title));
                link.addEventListener('click', async () => {
                    link.disabled = true;
                    try {
                        const opened = await (floating ? api.newsOpenArticle(row.url) : openNewsUrl(row.url));
                        if (!opened) throw new Error();
                        if (disposed) return;
                        visited.add(row.url);
                        link.classList.add('is-read');
                    } catch {
                        if (!disposed) status.textContent = '侧栏浏览器暂不可用，请稍后重试';
                    } finally { link.disabled = false; }
                });
                fragment.append(link);
            }
            offset += 48;
            if (offset < matches.length) fragment.append(more);
            list.append(fragment);
        }
        more.addEventListener('click', append);
        append();
    }
    async function load() {
        if (refresh.disabled) return;
        refresh.disabled = true;
        error = '';
        status.textContent = '正在读取热榜…';
        try {
            const result = await api.newsDailyHot();
            if (disposed) return;
            if (!Array.isArray(result?.data)) {
                error = result?.error || '热榜暂时不可用';
                return;
            }
            const counts = new Map();
            rows = result.data.map(row => {
                const rank = (counts.get(row.source) || 0) + 1;
                counts.set(row.source, rank);
                return { ...row, rank, key: `${row.title} ${row.source}`.toLowerCase() };
            }).sort((a, b) => a.rank - b.rank);
            const previous = section.value;
            const option = (label, value) => Object.assign(make('option', label), { value });
            section.replaceChildren(option(`总览 · ${counts.size} 个分区`, ''));
            for (const [source, n] of counts) section.append(option(`${source} · ${n}`, source));
            if (counts.has(previous)) section.value = previous;
            stamp = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
            show();
        } catch {
            error = '无法读取热榜，请稍后刷新';
        } finally {
            refresh.disabled = false;
            if (error && !disposed) status.textContent = error + (stamp ? ` · 保留 ${stamp} 结果` : '');
        }
    }
    refresh.addEventListener('click', load);
    search.addEventListener('input', show);
    section.addEventListener('change', show);
    void load();
    return { dispose() { disposed = true; panel.remove(); } };
}
