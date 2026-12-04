/* global serverBaseUrl, apiAuthHeader, currentFolder */
'use strict';

(() => {
    const el = id => document.getElementById(`thread-${id}`);
    const node = (tag, text, className) => {
        const item = document.createElement(tag);
        if (text !== undefined) item.textContent = text;
        if (className) item.className = className;
        return item;
    };
    const labels = { running: '检索进行中', cancelling: '正在取消', complete: '已完成', partial: '部分结果', failed: '检索失败', cancelled: '已取消', interrupted: '服务重启时中断', accepted: '通过', rejected: '拒绝', unknown: '未决' };
    const counters = { unique: '唯一候选', centers: '扩展中心', pending: '待审', inflight: '审查中', reviews: '审查次数', accepted: '通过', rejected: '拒绝', unknown: '未决' };
    const active = status => status === 'running' || status === 'cancelling';
    const dialog = el('config');
    let view;
    let nextOffset = null;
    let historyQuery = '';

    function newView(title, history = false) {
        view?.abort();
        view = new AbortController();
        el('title').textContent = title;
        el('status').textContent = '';
        for (const id of ['stats', 'events', 'chunks', 'history-list']) el(id).replaceChildren();
        el('history-panel').hidden = !history;
        el('result').hidden = history;
        el('cancel').hidden = true;
        el('cancel').disabled = false;
        el('cancel').onclick = null;
        el('more').hidden = true;
        el('overlay').hidden = false;
        dialog.close();
        el('back').focus();
        return view.signal;
    }

    async function request(path, { signal, body, method, cursor } = {}) {
        if (!serverBaseUrl) throw new Error('请先配置 VCP 服务器地址。');
        if (!apiAuthHeader) throw new Error('请先在 Memo 使用管理员账号登录。');
        const headers = { Authorization: apiAuthHeader };
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        if (cursor) headers['Last-Event-ID'] = String(cursor);
        const response = await fetch(`${serverBaseUrl}admin_api/memory/threads${path}`, {
            signal, method, headers, body: body === undefined ? undefined : JSON.stringify(body),
            redirect: 'error', credentials: 'omit', cache: 'no-store'
        });
        if (!response.ok) {
            const messages = { 400: '查询参数无效或所选索引已变更', 401: '管理员登录无效', 404: '任务不存在、已过期，或后端未启用脉络 API', 409: '没有可检索的索引', 429: '任务或观察连接已满', 503: '脉络服务暂不可用' };
            const detail = response.status === 400 ? await response.json().catch(() => null) : null;
            const names = detail?.code === 'INDICES_NOT_INDEXED' && Array.isArray(detail.indices)
                ? detail.indices.filter(name => typeof name === 'string').join('、') : '';
            const message = typeof detail?.error === 'string' ? detail.error : messages[response.status] || '脉络请求失败';
            throw new Error(`${message}${names ? `：${names}` : ''} (${response.status})`);
        }
        return response;
    }

    function stats(values = {}) {
        el('stats').replaceChildren(...Object.entries(counters).flatMap(([key, label]) =>
            [node('dt', label), node('dd', values?.[key] ?? '—')]));
    }

    function appendEvent(seq, event) {
        const description = {
            embedding: '查询向量化', probe: `${event.source ?? '召回'} · ${event.hits ?? 0} 个命中`,
            'review-queue': '更新审查队列', 'review-start': `送审块 #${event.id}`,
            'review-end': `块 #${event.id} · ${labels[event.status] ?? event.status}`,
            terminal: labels[event.status] ?? event.status,
            reset: '早期事件已超出保留窗口，从可用位置继续'
        };
        const list = el('events');
        const item = node('li', `#${seq} ${description[event.type] ?? event.type}`);
        list.prepend(item);
        if (list.children.length > 257) list.lastElementChild.remove();
    }

    async function consume(response, signal, receive) {
        if (!response.headers.get('content-type')?.includes('text/event-stream') || !response.body) {
            throw new Error('后端没有返回队列事件流');
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = '';
        try {
            while (!signal.aborted) {
                const { value, done } = await reader.read();
                if (done) break;
                pending += decoder.decode(value, { stream: true });
                let boundary;
                while ((boundary = /\r?\n\r?\n/.exec(pending))) {
                    const frame = pending.slice(0, boundary.index).split(/\r?\n/);
                    pending = pending.slice(boundary.index + boundary[0].length);
                    const id = frame.find(line => line.startsWith('id:'))?.slice(3).trim();
                    const data = frame.filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
                    if (!data) continue;
                    const event = JSON.parse(data);
                    receive(Number(id), frame.includes('event: reset') ? { ...event, type: 'reset' } : event);
                }
            }
        } finally {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
        }
    }

    function snapshot(job) {
        stats(job.progress);
        const detail = [labels[job.status] ?? job.status, job.reused === 'history' ? '命中历史快照' : '',
            job.reused === 'inflight' ? '合并在途任务' : '', ...(job.result?.reasons ?? []),
            job.archiveWriteFailed ? '归档写入失败' : ''];
        el('status').textContent = detail.filter(Boolean).join(' · ');
        el('cancel').hidden = job.status !== 'running';
        if (active(job.status)) return;
        const chunks = job.result?.chunks ?? [];
        const diagnostics = new Map((job.result?.diagnostics?.nodes ?? []).map(record => [record.id, record]));
        const output = document.createDocumentFragment();
        for (const chunk of chunks) {
            const card = node('article', undefined, 'thread-chunk');
            card.append(node('header', [chunk.recordedAt || '时间未标注', chunk.index, chunk.path, `块序 ${chunk.ordinal ?? '未知'}`].filter(Boolean).join(' · ')), node('pre', chunk.text));
            const evidence = diagnostics.get(chunk.id);
            if (evidence?.edges?.length) {
                const details = node('details');
                details.append(node('summary', '召回路径'));
                const edges = node('ul');
                for (const edge of evidence.edges) edges.append(node('li',
                    [edge.parentId != null ? `自块 #${edge.parentId}` : edge.source, edge.mode, edge.band].filter(Boolean).join(' · ')));
                details.append(edges);
                card.append(details);
            }
            output.append(card);
        }
        if (!chunks.length) output.append(node('p', '没有可展示的原始块。'));
        el('chunks').replaceChildren(output);
    }

    const showError = (error, signal) => {
        if (!signal?.aborted) el('status').textContent = error.message || '脉络请求失败';
    };

    async function observe(job, signal) {
        if (signal.aborted) return;
        snapshot(job);
        const path = `/${encodeURIComponent(job.jobId)}`;
        el('cancel').onclick = async () => {
            el('cancel').disabled = true;
            try {
                const current = await (await request(path, { method: 'DELETE', signal })).json();
                if (!signal.aborted && current.status === 'cancelling' && !el('cancel').hidden) {
                    el('status').textContent = labels.cancelling;
                    el('cancel').hidden = true;
                }
            } catch (error) { showError(error, signal); }
            finally { if (!signal.aborted) el('cancel').disabled = false; }
        };
        let cursor = 0;
        let terminal = false;
        let polling = false;
        let reused = job.reused;
        for (let attempt = 0; !signal.aborted; attempt++) {
            if (!polling) {
                try {
                    await consume(await request(`${path}/events`, { signal, cursor }), signal, (seq, event) => {
                        if (signal.aborted) return;
                        if (Number.isSafeInteger(seq)) cursor = seq;
                        if (event.type === 'terminal') terminal = true;
                        if (event.counts || event.progress) stats(event.counts ?? event.progress);
                        appendEvent(cursor, event);
                    });
                } catch (error) {
                    if (signal.aborted) return;
                    if (!active(job.status)) {
                        el('status').textContent += ` · 回放不可用：${error.message}`;
                        return;
                    }
                    showError(error, signal);
                }
            }
            if (signal.aborted || !active(job.status)) return;
            const latest = await (await request(path, { signal })).json();
            if (signal.aborted) return;
            snapshot({ ...latest, reused });
            if (!active(latest.status)) return;
            reused = null;
            if (terminal || attempt >= 2) polling = true;
            if (polling) el('status').textContent += ' · 事件流不可用，正在轮询状态';
            await new Promise(resolve => setTimeout(resolve, 900));
        }
    }

    async function loadHistory(signal, offset = 0) {
        el('more').hidden = true;
        try {
            const params = new URLSearchParams({ q: historyQuery, offset, limit: 30 });
            const page = await (await request(`?${params}`, { signal })).json();
            if (signal.aborted) return;
            const list = el('history-list');
            if (offset === 0) list.replaceChildren();
            for (const job of page.items) {
                const row = node('article', undefined, 'thread-history-row');
                const open = node('button', job.input.query, 'glass-btn');
                open.type = 'button';
                open.addEventListener('click', async () => {
                    const replay = newView(job.input.query);
                    try {
                        const item = await (await request(`/${encodeURIComponent(job.jobId)}`, { signal: replay })).json();
                        await observe(item, replay);
                    } catch (error) { showError(error, replay); }
                });
                row.append(open, node('small', `${new Date(job.startedAt).toLocaleString()} · ${labels[job.status] ?? job.status} · ${job.input.scope === 'all' ? `全库（${job.input.diaries.length} 个索引）` : job.input.diaries.join('、')}`));
                list.append(row);
            }
            if (!list.children.length) list.append(node('p', '没有匹配的历史。'));
            nextOffset = page.nextOffset;
            el('more').hidden = nextOffset == null;
        } catch (error) { showError(error, signal); }
    }

    function history() {
        const signal = newView('查询历史', true);
        historyQuery = el('history-q').value;
        void loadHistory(signal);
    }

    let remembered;
    function filterIndices() {
        const query = el('index-search').value.trim().toLowerCase();
        const rows = [...el('diaries').querySelectorAll('label')];
        for (const row of rows) {
            row.hidden = !row.querySelector('input').value.toLowerCase().includes(query);
        }
        el('index-empty').hidden = !rows.length || rows.some(row => !row.hidden);
    }
    el('index-search').addEventListener('input', filterIndices);
    el('index-search').addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.isComposing) event.preventDefault();
    });

    function renderScope() {
        const manual = el('scope').value === 'selected';
        el('manual').hidden = !manual;
        el('form-error').textContent = '';
        if (!manual) return;
        const list = el('diaries');
        const folders = globalThis.memoFolderCatalog;
        el('index-search').disabled = !folders?.length;
        el('index-empty').hidden = true;
        if (!folders?.length) {
            list.replaceChildren(node('p', folders ? 'Memo 目录为空。' : 'Memo 目录尚未加载，请刷新左侧文件夹列表后重试。'));
            return;
        }
        list.replaceChildren(...folders.map(name => {
            const label = node('label');
            const box = node('input');
            Object.assign(box, { type: 'checkbox', value: name, checked: remembered ? remembered.has(name) : name === currentFolder });
            box.addEventListener('change', () => {
                remembered = new Set([...list.querySelectorAll('input:checked')].map(input => input.value));
            });
            label.append(box, document.createTextNode(` ${name}`));
            return label;
        }));
        filterIndices();
    }
    el('open').addEventListener('click', () => {
        dialog.showModal();
        renderScope();
        el('query').focus();
    });
    el('scope').addEventListener('change', renderScope);

    el('close-config').addEventListener('click', () => dialog.close());
    el('add').addEventListener('click', () => {
        const parent = el('subs');
        if (parent.children.length >= 8) return;
        const row = node('div', undefined, 'thread-sub');
        const textLabel = node('label', '副查询');
        const input = node('input', undefined, 'glass-input');
        input.maxLength = 2000;
        textLabel.append(input);
        const weightLabel = node('label', '权重');
        const weight = node('input', undefined, 'glass-input');
        Object.assign(weight, { type: 'number', min: '.01', max: '1', step: 'any', value: '0.7', required: true });
        weightLabel.append(weight);
        const remove = node('button', undefined, 'nav-icon-btn scope-toggle-btn thread-remove');
        remove.title = '移除副查询';
        remove.setAttribute('aria-label', remove.title);
        const ns = 'http://www.w3.org/2000/svg';
        const icon = document.createElementNS(ns, 'svg');
        icon.setAttribute('viewBox', '0 0 24 24');
        icon.setAttribute('aria-hidden', 'true');
        const cross = document.createElementNS(ns, 'path');
        cross.setAttribute('d', 'm6 6 12 12M18 6 6 18');
        cross.setAttribute('stroke', 'currentColor');
        cross.setAttribute('stroke-width', '2');
        cross.setAttribute('stroke-linecap', 'round');
        icon.append(cross);
        remove.append(icon);
        remove.type = 'button';
        remove.addEventListener('click', () => { row.remove(); el('add').disabled = false; });
        row.append(textLabel, weightLabel, remove);
        parent.append(row);
        el('add').disabled = parent.children.length >= 8;
        input.focus();
    });
    el('back').addEventListener('click', () => {
        view?.abort();
        el('overlay').hidden = true;
        el('open').focus();
    });
    el('history').addEventListener('click', history);
    el('overlay-history').addEventListener('click', history);
    el('history-form').addEventListener('submit', event => { event.preventDefault(); history(); el('history-q').focus(); });
    el('more').addEventListener('click', () => { if (nextOffset != null) void loadHistory(view.signal, nextOffset); });
    el('form').addEventListener('submit', async event => {
        event.preventDefault();
        const query = el('query').value.trim();
        if (!query) { el('form-error').textContent = '请输入主查询。'; return; }
        const scope = el('scope').value;
        const diaries = [...el('diaries').querySelectorAll('input:checked')].map(input => input.value);
        if (scope === 'selected' && !diaries.length) {
            el('form-error').textContent = '请至少勾选一个索引，或切换到全库。';
            return;
        }
        const subqueries = [...el('subs').children].map(row => {
            const [text, weight] = row.querySelectorAll('input');
            return { text: text.value.trim(), weight: weight.valueAsNumber };
        }).filter(item => item.text);
        const refresh = el('refresh').checked;
        const signal = newView(query);
        el('status').textContent = '正在提交…';
        try {
            const job = await (await request('', { method: 'POST', signal, body: { query, subqueries, scope, refresh, ...(scope === 'selected' ? { diaries } : {}) } })).json();
            await observe(job, signal);
        } catch (error) { showError(error, signal); }
    });
})();
