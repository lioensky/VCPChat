const MAX_HITS = 5000;
const literal = query => new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');

export function findInBody(body, query) {
    const hits = [], pattern = literal(query);
    for (const block of body.querySelectorAll('p,h2,h3,h4,h5,th,td,caption,.equation')) {
        const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
            acceptNode: node => node.parentElement.closest('.katex-mathml') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
        });
        const runs = [];
        let text = '';
        for (let node; (node = walker.nextNode());) {
            if (!node.length) continue;
            text += node.data;
            runs.push({ node, end: text.length });
        }
        let first = 0, last = 0;
        for (const match of text.matchAll(pattern)) {
            const from = match.index, to = from + match[0].length;
            while (runs[first].end <= from) first++;
            last = Math.max(first, last);
            while (runs[last].end < to) last++;
            const range = new Range();
            range.setStart(runs[first].node, from - (runs[first - 1]?.end ?? 0));
            range.setEnd(runs[last].node, to - (runs[last - 1]?.end ?? 0));
            if (hits.length === MAX_HITS) return { hits, truncated: true };
            hits.push(range);
        }
    }
    return { hits };
}

export function findInPdf(doc, jump) {
    const recent = new Map();
    function textAt(number) {
        const cached = recent.get(number);
        if (cached) return cached;
        if (recent.size >= 96) recent.delete(recent.keys().next().value);
        const pending = doc.getPage(number).then(page => page.getTextContent()).then(({items}) =>
            items.map(item => (item.str || '') + (item.hasEOL ? ' ' : '')).join('').replace(/\s+/g, ' '));
        recent.set(number, pending);
        pending.catch(() => { if (recent.get(number) === pending) recent.delete(number); });
        return pending;
    }
    return {
        jump,
        async scan(query, signal) {
            const pattern = literal(query.replace(/\s+/g, ' '));
            const hits = [];
            let readable = false;
            for (let number = 1; number <= doc.numPages; number++) {
                signal.throwIfAborted();
                const text = await textAt(number);
                signal.throwIfAborted();
                readable ||= Boolean(text.trim());
                pattern.lastIndex = 0;
                while (pattern.test(text)) {
                    if (hits.length === MAX_HITS) return { hits, truncated: true };
                    hits.push(number);
                }
            }
            return { hits, empty: !readable };
        }
    };
}

export function setupPaperFind(reading) {
    const byId = suffix => document.getElementById(`paper-find${suffix}`);
    const bar = byId(''), input = byId('-input'), count = byId('-count');
    const prev = byId('-prev'), next = byId('-next'), toggle = document.getElementById('find-toggle');
    let source, controller, timer, hits = [], index = -1, truncated, returnFocus;
    function setCount(text) {
        count.textContent = text;
        prev.disabled = next.disabled = !hits.length;
    }
    function clear() {
        clearTimeout(timer);
        controller?.abort();
        hits = []; index = -1;
        CSS.highlights.delete('scholar-match'); CSS.highlights.delete('scholar-current');
        setCount('');
    }
    function reveal(delta) {
        if (!hits.length) return;
        index = (index + delta + hits.length) % hits.length;
        const hit = hits[index];
        setCount(`${index + 1} / ${hits.length}${truncated ? '+' : ''}${source.jump ? ` · 第 ${hit} 页` : ''}`);
        if (source.jump) { source.jump(hit); return; }
        const highlight = new window.Highlight(hit);
        highlight.priority = 1;
        CSS.highlights.set('scholar-current', highlight);
        const rect = hit.getBoundingClientRect(), viewport = reading.getBoundingClientRect();
        if (rect.top < viewport.top + 12 || rect.bottom > viewport.bottom - 12) {
            reading.scrollTop += rect.top - viewport.top - reading.clientHeight * .32;
        }
        const horizontal = hit.startContainer.parentElement.closest('.paper-table-scroll, .equation-content');
        if (horizontal) {
            const bounds = horizontal.getBoundingClientRect();
            if (rect.left < bounds.left || rect.right > bounds.left + horizontal.clientWidth) {
                horizontal.scrollLeft += rect.left - bounds.left - 12;
            }
        }
    }
    function schedule() {
        clear();
        const query = input.value.trim();
        if (!query || !source) return;
        controller = new AbortController();
        const { signal } = controller;
        setCount('查找中…');
        timer = setTimeout(async () => {
            try {
                const result = await source.scan(query, signal);
                if (signal.aborted) return;
                ({ hits, truncated } = result);
                if (!hits.length) { setCount(result.empty ? 'PDF 无可搜索文本层' : '未找到'); return; }
                if (!source.jump) CSS.highlights.set('scholar-match', new window.Highlight(...hits));
                reveal(1);
            } catch { if (!signal.aborted) setCount('查找失败'); }
        }, 110);
    }
    function open() {
        if (!source) return;
        if (bar.hidden) {
            returnFocus = document.activeElement;
            bar.hidden = false;
            toggle.setAttribute('aria-expanded', 'true');
            schedule();
        }
        input.focus(); input.select();
    }
    function close(restore = true) {
        if (bar.hidden) return;
        const hadFocus = bar.contains(document.activeElement);
        bar.hidden = true;
        toggle.setAttribute('aria-expanded', 'false');
        clear();
        if (restore && hadFocus) {
            const target = returnFocus?.isConnected && !returnFocus.disabled && returnFocus !== document.body ? returnFocus : reading;
            target.focus({ preventScroll: true });
        }
        returnFocus = null;
    }
    toggle.addEventListener('click', () => bar.hidden ? open() : close());
    byId('-close').addEventListener('click', () => close());
    input.addEventListener('input', event => { if (!event.isComposing) schedule(); });
    input.addEventListener('compositionend', schedule);
    prev.addEventListener('click', () => reveal(-1));
    next.addEventListener('click', () => reveal(1));
    document.addEventListener('keydown', event => {
        if (event.isComposing || document.querySelector('dialog[open]')) return;
        if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f' && source) {
            event.preventDefault(); open();
        } else if (!bar.hidden && event.key === 'Escape') {
            event.preventDefault(); close();
        } else if (bar.contains(event.target) && event.target === input && event.key === 'Enter') {
            event.preventDefault(); reveal(event.shiftKey ? -1 : 1);
        }
    });
    return {
        setSource(value) {
            if (!value) { close(); input.value = ''; }
            source = value;
            toggle.disabled = !value;
        }
    };
}
