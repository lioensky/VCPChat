/* global serverBaseUrl, apiAuthHeader, currentFolder, graphState, openAssociationConfig, renderThreadNetwork, focusGraphNodeById, openMemo */
'use strict';

(() => {
    const el = id => document.getElementById(`thread-${id}`);
    const byId = id => document.getElementById(id);
    const node = (tag, text, className) => {
        const item = document.createElement(tag);
        if (text !== undefined) item.textContent = text;
        if (className) item.className = className;
        return item;
    };

    const labels = {
        running: '检索进行中',
        cancelling: '正在取消',
        complete: '已完成',
        partial: '部分结果',
        failed: '检索失败',
        cancelled: '已取消',
        interrupted: '服务重启时中断',
        accepted: '通过',
        rejected: '拒绝',
        unknown: '未决'
    };
    const counters = {
        unique: '唯一候选',
        centers: '扩展中心',
        pending: '待审',
        inflight: '审查中',
        reviews: '审查次数',
        accepted: '通过',
        rejected: '拒绝',
        unknown: '未决'
    };
    const active = status => status === 'running' || status === 'cancelling';
    const dialog = el('config');
    let view;
    let nextOffset = null;
    let historyQuery = '';
    let origin = null;

    const wb = byId('workbench-overlay');
    const network = byId('neural-graph-overlay');
    network.append(el('overlay'));

    // ========== 全景阅读状态 ==========
    const PAGE_SIZE = 50;
    const readerState = {
        title: '',
        chunks: [],
        diagnostics: new Map(),
        filtered: [],
        renderedCount: 0,
        search: '',
        sort: 'time-asc',
        folderFilter: '',
        compact: false,
        onlyPicked: false,
        focusedIndex: -1,
        hasGraph: false
    };

    const picks = new Map();

    function extractPeriod(recordedAt, useDay = false) {
        if (!recordedAt || typeof recordedAt !== 'string') return '未标日期';
        const m = recordedAt.match(/(\d{4})[-/.](\d{1,2})(?:[-/.](\d{1,2}))?/);
        if (!m) return '未标日期';
        const y = m[1];
        const mo = m[2].padStart(2, '0');
        if (useDay && m[3]) return `${y}-${mo}-${m[3].padStart(2, '0')}`;
        return `${y}-${mo}`;
    }

    function parseChunkMemo(chunk) {
        const parts = typeof chunk.path === 'string' ? chunk.path.trim().replace(/\\/g, '/').split('/') : [];
        if (parts.length === 1 && chunk.index) parts.unshift(chunk.index);
        const valid = parts.length >= 2 && parts[0] === chunk.index &&
            parts.every(p => p && p !== '.' && p !== '..' && !/[:\\/]/.test(p));
        if (!valid) return null;
        return {
            parts,
            folderName: parts[0],
            name: parts.at(-1),
            key: parts.join('/'),
            pickable: parts.length === 2
        };
    }

    function setWorkbenchTab(tab) {
        const writingBtn = byId('wb-writing');
        const threadBtn = byId('wb-thread');
        if (writingBtn) {
            const isWriting = tab === 'writing';
            writingBtn.classList.toggle('active', isWriting);
            writingBtn.setAttribute('aria-selected', String(isWriting));
        }
        if (threadBtn) {
            const isThread = tab === 'thread';
            threadBtn.classList.toggle('active', isThread);
            threadBtn.setAttribute('aria-selected', String(isThread));
        }
    }

    // 三态视图控制：'graph' | 'reader' | 'queue' | 'history'
    function setThreadView(mode) {
        const overlay = el('overlay');
        const tabs = byId('thread-view-tabs');
        const tabReader = el('tab-reader');
        const tabGraph = el('tab-graph');
        const tabQueue = el('tab-queue');

        if (mode === 'graph') {
            overlay.hidden = true;
            if (tabs) tabs.hidden = !readerState.hasGraph;
        } else {
            overlay.hidden = false;
            overlay.dataset.mode = mode;
            el('history-panel').hidden = mode !== 'history';
            el('result').hidden = mode !== 'reader';
            const subLabel = el('subbar-label');
            if (subLabel) {
                subLabel.textContent = mode === 'history'
                    ? '记忆脉络 / 历史记录'
                    : mode === 'queue'
                        ? '记忆脉络 / 检索与审查队列'
                        : '记忆脉络 / 全景阅读';
            }
            if (tabs) tabs.hidden = !readerState.hasGraph || mode === 'history';
        }

        const updateTab = (btn, isActive) => {
            if (!btn) return;
            btn.classList.toggle('active', isActive);
            btn.setAttribute('aria-selected', String(isActive));
        };
        updateTab(tabReader, mode === 'reader');
        updateTab(tabGraph, mode === 'graph');
        updateTab(tabQueue, mode === 'queue');
    }

    const revealShelf = () => {
        if (network.style.display !== 'flex') network.dataset.empty = '';
        network.style.display = 'flex';
        wb.style.display = 'none';
        el('overlay').hidden = false;
    };

    const refreshPicks = () => {
        const collectBtn = el('collect');
        collectBtn.disabled = !picks.size;
        collectBtn.textContent = `挂入工作台 (${picks.size})`;

        const selectAllBtn = el('select-all');
        if (selectAllBtn) {
            const pickable = readerState.filtered.filter(c => parseChunkMemo(c)?.pickable);
            selectAllBtn.hidden = pickable.length === 0;
            const allPicked = pickable.length > 0 && pickable.every(c => picks.has(parseChunkMemo(c).key));
            selectAllBtn.textContent = allPicked ? '取消全选' : `全选 (${pickable.length})`;
        }
    };

    // 顶部三态 Tab 绑定
    el('tab-reader')?.addEventListener('click', () => setThreadView('reader'));
    el('tab-graph')?.addEventListener('click', () => setThreadView('graph'));
    el('tab-queue')?.addEventListener('click', () => setThreadView('queue'));

    byId('wb-writing').onclick = () => {
        wb.dataset.pane = 'writing';
        setWorkbenchTab('writing');
        wb.style.display = 'flex';
    };

    byId('wb-thread').onclick = () => {
        setWorkbenchTab('thread');
        if (!view || view.signal.aborted) history();
        else {
            revealShelf();
            setThreadView(readerState.chunks.length ? 'reader' : 'queue');
        }
    };

    byId('network-history').onclick = history;
    byId('network-writing').onclick = () => byId('wb-writing').click();

    const drawerBtn = byId('network-thread-drawer-btn');
    if (drawerBtn) {
        drawerBtn.onclick = () => setThreadView('reader');
    }

    // ========== 全景阅读：筛选、目录、渐进渲染、高亮、键盘遍历 ==========

    function buildHighlightedPre(text, query) {
        const pre = node('pre');
        const str = String(text ?? '');
        const term = query.trim();
        if (!term) {
            pre.textContent = str;
            return pre;
        }
        const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(escaped, 'gi');
        let lastIndex = 0;
        let match;
        while ((match = re.exec(str)) !== null) {
            if (match.index > lastIndex) {
                pre.append(document.createTextNode(str.slice(lastIndex, match.index)));
            }
            const mark = node('mark', match[0], 'thread-highlight');
            pre.append(mark);
            lastIndex = re.lastIndex;
            if (re.lastIndex === match.index) re.lastIndex++;
        }
        if (lastIndex < str.length) {
            pre.append(document.createTextNode(str.slice(lastIndex)));
        }
        return pre;
    }

    function createChunkCard(chunk, index) {
        const card = node('article', undefined, 'thread-chunk');
        card.dataset.chunkId = String(chunk.id ?? index);
        card.dataset.readerIdx = String(index);
        if (index === readerState.focusedIndex) card.classList.add('active-focus');

        const header = node('header', undefined, 'thread-chunk-header');
        header.append(
            node('span', `#${index + 1}`, 'thread-seq-badge'),
            node('span', chunk.recordedAt || '时间未标注', 'thread-meta-pill')
        );
        if (chunk.index) header.append(node('span', chunk.index, 'thread-meta-pill folder'));
        header.append(node('span', `块序 ${chunk.ordinal ?? '未知'}`, 'thread-meta-pill'));
        if (chunk.path) header.append(node('span', chunk.path, 'thread-chunk-path'));

        card.append(header, buildHighlightedPre(chunk.text, readerState.search));

        const memoInfo = parseChunkMemo(chunk);
        const footer = node('div', undefined, 'thread-chunk-footer');
        const leftActions = node('div', undefined, 'thread-chunk-actions');
        const rightActions = node('div', undefined, 'thread-chunk-actions');

        if (memoInfo?.pickable) {
            const box = node('input');
            box.type = 'checkbox';
            box.value = memoInfo.key;
            box.checked = picks.has(memoInfo.key);
            const label = node('label', undefined, 'thread-pick-label');
            label.append(box, document.createTextNode('选入工作台'));
            box.onchange = () => {
                if (box.checked) {
                    picks.set(memoInfo.key, {
                        folderName: memoInfo.folderName,
                        name: memoInfo.name,
                        preview: chunk.text
                    });
                } else {
                    picks.delete(memoInfo.key);
                }
                for (const peer of el('chunks').querySelectorAll('input[type=checkbox]')) {
                    if (peer.value === memoInfo.key) peer.checked = box.checked;
                }
                refreshPicks();
            };
            leftActions.append(label);
        }

        if (readerState.hasGraph && chunk.id != null) {
            const locBtn = node('button', '在图谱中定位', 'glass-btn sm');
            locBtn.type = 'button';
            locBtn.onclick = () => {
                setThreadView('graph');
                if (typeof focusGraphNodeById === 'function') {
                    focusGraphNodeById(chunk.id);
                }
            };
            rightActions.append(locBtn);
        }

        if (memoInfo) {
            const openBtn = node('button', '查看原文', 'glass-btn sm');
            openBtn.type = 'button';
            openBtn.onclick = () => {
                if (typeof openMemo === 'function') {
                    openMemo({ name: memoInfo.name, folderName: memoInfo.folderName });
                }
            };
            rightActions.append(openBtn);

            const linkBtn = node('button', '展开联想', 'glass-btn sm');
            linkBtn.type = 'button';
            linkBtn.onclick = () => {
                origin = linkBtn;
                network.style.display = 'none';
                el('overlay').dataset.detour = '';
                byId('close-graph-btn').title = '返回脉络原位置';
                el('overlay').hidden = true;
                void openAssociationConfig({
                    path: memoInfo.key,
                    name: memoInfo.name,
                    folderName: memoInfo.folderName
                });
            };
            rightActions.append(linkBtn);
        }

        footer.append(leftActions, rightActions);
        card.append(footer);

        const evidence = readerState.diagnostics.get(chunk.id);
        if (evidence?.edges?.length) {
            const details = node('details');
            details.append(node('summary', `召回路径 (${evidence.edges.length})`));
            const edges = node('ul');
            for (const edge of evidence.edges) {
                edges.append(node('li', [
                    edge.parentId != null ? `自块 #${edge.parentId}` : edge.source,
                    edge.mode,
                    edge.band
                ].filter(Boolean).join(' · ')));
            }
            details.append(edges);
            card.append(details);
        }

        card.addEventListener('click', (e) => {
            if (e.target.closest('button, input, label, summary, a')) return;
            setFocusedChunkIndex(index, false);
        });

        return card;
    }

    function computeFilteredChunks() {
        const term = readerState.search.trim().toLowerCase();
        let list = readerState.chunks.filter(c => {
            if (readerState.folderFilter && c.index !== readerState.folderFilter) return false;
            if (readerState.onlyPicked) {
                const info = parseChunkMemo(c);
                if (!info || !picks.has(info.key)) return false;
            }
            if (term) {
                const hay = `${c.recordedAt || ''} ${c.index || ''} ${c.path || ''} ${c.text || ''}`.toLowerCase();
                if (!hay.includes(term)) return false;
            }
            return true;
        });

        if (readerState.sort === 'time-asc') {
            list = [...list].sort((a, b) => (a.recordedAt || '9999').localeCompare(b.recordedAt || '9999'));
        } else if (readerState.sort === 'time-desc') {
            list = [...list].sort((a, b) => (b.recordedAt || '0000').localeCompare(a.recordedAt || '0000'));
        }
        return list;
    }

    function renderToc() {
        const periodsEl = el('toc-periods');
        const foldersEl = el('toc-folders');
        if (!periodsEl || !foldersEl) return;

        // 1. 来源知识库过滤芯片
        const folderCounts = new Map();
        for (const c of readerState.chunks) {
            const f = c.index || '未分类';
            folderCounts.set(f, (folderCounts.get(f) || 0) + 1);
        }
        foldersEl.replaceChildren();
        const allChip = node('button', `全部 (${readerState.chunks.length})`, `thread-folder-chip${!readerState.folderFilter ? ' active' : ''}`);
        allChip.type = 'button';
        allChip.onclick = () => {
            readerState.folderFilter = '';
            renderReaderList();
        };
        foldersEl.append(allChip);

        for (const [folder, count] of folderCounts.entries()) {
            const chip = node('button', `${folder} (${count})`, `thread-folder-chip${readerState.folderFilter === folder ? ' active' : ''}`);
            chip.type = 'button';
            chip.onclick = () => {
                readerState.folderFilter = readerState.folderFilter === folder ? '' : folder;
                renderReaderList();
            };
            foldersEl.append(chip);
        }

        // 2. 时间段目录
        const monthSet = new Set();
        for (const c of readerState.filtered) {
            const m = extractPeriod(c.recordedAt, false);
            if (m !== '未标日期') monthSet.add(m);
        }
        const useDay = monthSet.size === 1 && readerState.filtered.length > 8;
        readerState.useDayPeriod = useDay;

        const periodCounts = new Map();
        const periodFirstIdx = new Map();
        readerState.filtered.forEach((c, idx) => {
            const p = extractPeriod(c.recordedAt, useDay);
            periodCounts.set(p, (periodCounts.get(p) || 0) + 1);
            if (!periodFirstIdx.has(p)) periodFirstIdx.set(p, idx);
        });

        periodsEl.replaceChildren();
        for (const [period, count] of periodCounts.entries()) {
            const btn = node('button', undefined, 'thread-toc-item');
            btn.type = 'button';
            btn.dataset.period = period;
            btn.append(node('span', period), node('span', String(count), 'thread-toc-count'));
            btn.onclick = () => {
                const targetIdx = periodFirstIdx.get(period) ?? 0;
                if (targetIdx >= readerState.renderedCount) {
                    appendReaderBatch(targetIdx - readerState.renderedCount + PAGE_SIZE);
                }
                const scroller = el('reader-scroll');
                const targetCard = el('chunks').querySelector(`[data-reader-idx="${targetIdx}"]`);
                if (!targetCard) return;
                // Sticky dividers may already be pinned away from their original month.
                const inset = parseFloat(getComputedStyle(scroller).paddingTop) || 0;
                scroller.scrollTo({
                    top: scroller.scrollTop + targetCard.getBoundingClientRect().top
                        - scroller.getBoundingClientRect().top - scroller.clientTop - inset,
                    behavior: 'instant'
                });
                setFocusedChunkIndex(targetIdx, false);
                periodsEl.querySelectorAll('.thread-toc-item').forEach(i => i.classList.toggle('active', i === btn));
            };
            periodsEl.append(btn);
        }
        if (periodsEl.firstElementChild) periodsEl.firstElementChild.classList.add('active');
    }

    function appendReaderBatch(batchSize = PAGE_SIZE) {
        const container = el('chunks');
        const list = readerState.filtered;
        const start = readerState.renderedCount;
        const end = Math.min(list.length, start + batchSize);
        if (start >= end) return;

        const frag = document.createDocumentFragment();
        const showPeriodDividers = readerState.sort !== 'recall';
        let lastPeriod = start > 0 ? extractPeriod(list[start - 1].recordedAt, readerState.useDayPeriod) : null;

        // 预先统计各时间段数量用于分隔条显示
        const periodTotals = new Map();
        if (showPeriodDividers) {
            for (const c of list) {
                const p = extractPeriod(c.recordedAt, readerState.useDayPeriod);
                periodTotals.set(p, (periodTotals.get(p) || 0) + 1);
            }
        }

        for (let i = start; i < end; i++) {
            const chunk = list[i];
            if (showPeriodDividers) {
                const p = extractPeriod(chunk.recordedAt, readerState.useDayPeriod);
                if (p !== lastPeriod) {
                    const divider = node('div', undefined, 'thread-period-divider');
                    divider.dataset.periodDivider = p;
                    divider.append(
                        node('span', p, 'thread-period-title'),
                        node('span', `${periodTotals.get(p)} 条记忆`, 'thread-period-count')
                    );
                    frag.append(divider);
                    lastPeriod = p;
                }
            }
            frag.append(createChunkCard(chunk, i));
        }

        container.append(frag);
        readerState.renderedCount = end;

        const moreWrap = el('chunks-more-wrap');
        const moreBtn = el('chunks-more');
        if (moreWrap && moreBtn) {
            const remaining = list.length - end;
            moreWrap.hidden = remaining <= 0;
            if (remaining > 0) {
                moreBtn.textContent = `继续加载（剩余 ${remaining} 块）`;
            }
        }
        updateReaderProgress();
    }

    function updateReaderProgress() {
        const prog = el('reader-progress');
        const countEl = el('reader-count');
        const total = readerState.filtered.length;
        if (countEl) {
            countEl.textContent = total === readerState.chunks.length
                ? `共 ${total} 块`
                : `筛选 ${total} / ${readerState.chunks.length} 块`;
        }
        if (prog) {
            const cur = readerState.focusedIndex >= 0 ? readerState.focusedIndex + 1 : Math.min(readerState.renderedCount, total);
            prog.textContent = `${cur}/${total}`;
        }
    }

    function renderReaderList() {
        readerState.filtered = computeFilteredChunks();
        readerState.renderedCount = 0;
        readerState.focusedIndex = readerState.filtered.length ? 0 : -1;

        const container = el('chunks');
        container.classList.toggle('compact-mode', readerState.compact);
        container.replaceChildren();

        renderToc();

        if (!readerState.filtered.length) {
            container.append(node('p', '当前筛选条件下没有匹配的记忆块。', 'small-text'));
            const moreWrap = el('chunks-more-wrap');
            if (moreWrap) moreWrap.hidden = true;
            updateReaderProgress();
            refreshPicks();
            return;
        }

        appendReaderBatch(PAGE_SIZE);
        const scroller = el('reader-scroll');
        if (scroller) scroller.scrollTop = 0;
        refreshPicks();
    }

    function setFocusedChunkIndex(idx, shouldScroll = true) {
        if (!readerState.filtered.length) return;
        const clamped = Math.max(0, Math.min(readerState.filtered.length - 1, idx));
        if (clamped >= readerState.renderedCount) {
            appendReaderBatch(clamped - readerState.renderedCount + PAGE_SIZE);
        }
        readerState.focusedIndex = clamped;
        const cards = el('chunks').querySelectorAll('.thread-chunk');
        let targetEl = null;
        cards.forEach(c => {
            const match = Number(c.dataset.readerIdx) === clamped;
            c.classList.toggle('active-focus', match);
            if (match) targetEl = c;
        });
        if (shouldScroll && targetEl) {
            targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        updateReaderProgress();
    }

    // 供图谱节点详情“在阅读中定位”调用
    window.locateThreadChunkInReader = (chunkId) => {
        setThreadView('reader');
        // 如果当前被筛选隐藏，先重置筛选确保一定能定位到
        let idx = readerState.filtered.findIndex(c => String(c.id) === String(chunkId));
        if (idx < 0) {
            readerState.search = '';
            readerState.folderFilter = '';
            readerState.onlyPicked = false;
            const searchInput = el('reader-search');
            if (searchInput) searchInput.value = '';
            el('reader-picked')?.classList.remove('primary');
            renderReaderList();
            idx = readerState.filtered.findIndex(c => String(c.id) === String(chunkId));
        }
        if (idx >= 0) {
            setFocusedChunkIndex(idx, true);
        }
    };

    // 绑定全景阅读工具栏事件
    let readerSearchTimer;
    el('reader-search')?.addEventListener('input', (e) => {
        clearTimeout(readerSearchTimer);
        readerSearchTimer = setTimeout(() => {
            readerState.search = e.target.value;
            renderReaderList();
        }, 160);
    });

    el('reader-sort')?.addEventListener('change', (e) => {
        readerState.sort = e.target.value;
        renderReaderList();
    });

    el('reader-compact')?.addEventListener('click', (e) => {
        readerState.compact = !readerState.compact;
        e.currentTarget.classList.toggle('primary', readerState.compact);
        e.currentTarget.textContent = readerState.compact ? '展开全文' : '紧凑视图';
        el('chunks').classList.toggle('compact-mode', readerState.compact);
    });

    el('reader-picked')?.addEventListener('click', (e) => {
        readerState.onlyPicked = !readerState.onlyPicked;
        e.currentTarget.classList.toggle('primary', readerState.onlyPicked);
        renderReaderList();
    });

    el('chunks-more')?.addEventListener('click', () => appendReaderBatch(PAGE_SIZE));
    el('chunks-all')?.addEventListener('click', () => appendReaderBatch(readerState.filtered.length));

    el('select-all')?.addEventListener('click', () => {
        const pickable = readerState.filtered.map(c => ({ c, info: parseChunkMemo(c) })).filter(x => x.info?.pickable);
        if (!pickable.length) return;
        const shouldPick = !pickable.every(x => picks.has(x.info.key));
        for (const { c, info } of pickable) {
            if (shouldPick) {
                picks.set(info.key, { folderName: info.folderName, name: info.name, preview: c.text });
            } else {
                picks.delete(info.key);
            }
        }
        el('chunks').querySelectorAll('input[type="checkbox"]').forEach(box => {
            box.checked = picks.has(box.value);
        });
        refreshPicks();
    });

    // 一键独立窗口全文阅读当前筛选结果
    el('reader-fullread')?.addEventListener('click', async () => {
        const list = readerState.filtered;
        if (!list.length) return;
        const header = `# 记忆脉络全景阅读 · ${readerState.title}\n\n共 ${list.length} 个记忆块\n\n---\n\n`;
        const body = list.map((c, i) =>
            `## ${i + 1}. [${c.recordedAt || '未标日期'}] ${c.index || ''} / ${c.path || ''}\n\n${c.text || ''}\n`
        ).join('\n---\n\n');
        const fullText = header + body;
        const desktopApi = window.utilityAPI || window.electronAPI;
        try {
            if (desktopApi?.openTextInNewWindow) {
                const theme = await desktopApi.getCurrentTheme?.() || 'dark';
                await desktopApi.openTextInNewWindow(fullText, `脉络全景阅读 (${list.length} 块)`, theme);
            } else {
                await navigator.clipboard.writeText(fullText);
                alert(`已将全部 ${list.length} 个记忆块复制到剪贴板`);
            }
        } catch (err) {
            alert('打开独立阅读失败: ' + err.message);
        }
    });

    // 全景阅读键盘快捷遍历 (J/K/Space)
    document.addEventListener('keydown', (e) => {
        const overlay = el('overlay');
        if (!overlay || overlay.hidden || overlay.dataset.mode !== 'reader') return;
        if (document.activeElement && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) return;

        if (e.key === 'j' || e.key === 'J' || e.key === 'ArrowDown') {
            e.preventDefault();
            setFocusedChunkIndex(readerState.focusedIndex + 1, true);
        } else if (e.key === 'k' || e.key === 'K' || e.key === 'ArrowUp') {
            e.preventDefault();
            setFocusedChunkIndex(readerState.focusedIndex - 1, true);
        } else if (e.key === ' ') {
            const focusedChunk = readerState.filtered[readerState.focusedIndex];
            const info = focusedChunk ? parseChunkMemo(focusedChunk) : null;
            if (info?.pickable) {
                e.preventDefault();
                if (picks.has(info.key)) picks.delete(info.key);
                else picks.set(info.key, { folderName: info.folderName, name: info.name, preview: focusedChunk.text });
                el('chunks').querySelectorAll('input[type="checkbox"]').forEach(box => {
                    if (box.value === info.key) box.checked = picks.has(info.key);
                });
                refreshPicks();
            }
        }
    });

    el('collect').onclick = async () => {
        if (!picks.size) return;
        await window.DiaryWorkbench.addMemos([...picks.values()]);
        picks.clear();
        el('chunks').querySelectorAll('input:checked').forEach(box => { box.checked = false; });
        refreshPicks();
        byId('wb-writing').click();
    };

    function restoreThread() {
        if (!origin) {
            el('overlay').hidden = true;
            delete network.dataset.empty;
            return;
        }
        revealShelf();
        delete el('overlay').dataset.detour;
        setThreadView('reader');
        origin.focus({ preventScroll: true });
        byId('close-graph-btn').title = '退出探索视图';
        origin = null;
    }

    document.addEventListener('memo:graph-closed', restoreThread);

    byId('node-thread-btn').addEventListener('click', () => {
        if (!graphState.selectedNode) return;
        el('query').value = `「${graphState.selectedNode.name}」涉及的事件是怎样演进的？`;
        el('open').click();
    });

    function newView(title, isHistory = false) {
        revealShelf();
        origin = null;
        view?.abort();
        view = new AbortController();

        picks.clear();
        readerState.title = title;
        readerState.chunks = [];
        readerState.filtered = [];
        readerState.diagnostics = new Map();
        readerState.hasGraph = false;
        readerState.search = '';
        readerState.folderFilter = '';
        readerState.onlyPicked = false;
        if (el('reader-search')) el('reader-search').value = '';
        el('reader-picked')?.classList.remove('primary');

        el('title').textContent = title;
        el('status').textContent = '';
        for (const id of ['stats', 'events', 'chunks', 'history-list']) el(id).replaceChildren();
        refreshPicks();
        el('cancel').hidden = true;
        el('cancel').disabled = false;
        el('cancel').onclick = null;
        el('more').hidden = true;
        setThreadView(isHistory ? 'history' : 'queue');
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
            signal,
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
            redirect: 'error',
            credentials: 'omit',
            cache: 'no-store'
        });
        if (!response.ok) {
            const messages = {
                400: '查询参数无效或所选索引已变更',
                401: '管理员登录无效',
                404: '任务不存在、已过期，或后端未启用脉络 API',
                409: '没有可检索的索引',
                429: '任务或观察连接已满',
                503: '脉络服务暂不可用'
            };
            const detail = response.status === 400 ? await response.json().catch(() => null) : null;
            const names = detail?.code === 'INDICES_NOT_INDEXED' && Array.isArray(detail.indices)
                ? detail.indices.filter(name => typeof name === 'string').join('、') : '';
            const message = typeof detail?.error === 'string' ? detail.error : messages[response.status] || '脉络请求失败';
            throw new Error(`${message}${names ? `：${names}` : ''} (${response.status})`);
        }
        return response;
    }

    function stats(values = {}) {
        el('stats').replaceChildren(...Object.entries(counters).map(([key, label]) => {
            const card = node('div', undefined, `thread-stat-card stat-${key}`);
            card.append(node('dt', label), node('dd', values?.[key] ?? '—'));
            return card;
        }));
    }

    function appendEvent(seq, event) {
        const description = {
            embedding: '查询向量化',
            probe: `${event.source ?? '召回'} · ${event.hits ?? 0} 个命中`,
            'review-queue': '更新审查队列',
            'review-start': `送审块 #${event.id}`,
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
        const detail = [
            labels[job.status] ?? job.status,
            job.reused === 'history' ? '命中历史快照' : '',
            job.reused === 'inflight' ? '合并在途任务' : '',
            ...(job.result?.reasons ?? []),
            job.archiveWriteFailed ? '归档写入失败' : ''
        ];
        el('status').textContent = detail.filter(Boolean).join(' · ');
        el('cancel').hidden = job.status !== 'running';
        if (active(job.status)) return;

        const chunks = job.result?.chunks ?? [];
        readerState.chunks = chunks;
        readerState.diagnostics = new Map((job.result?.diagnostics?.nodes ?? []).map(record => [record.id, record]));

        const graphReady = typeof renderThreadNetwork === 'function' &&
            renderThreadNetwork(el('title').textContent, job.result ?? {});
        readerState.hasGraph = Boolean(graphReady);

        renderReaderList();

        // 复杂长脉络（>= 20 块）默认进入清晰的全景阅读模式，短脉络默认进入脉络图谱，顶栏随时一键切换
        if (chunks.length >= 20 || !graphReady) {
            setThreadView('reader');
        } else {
            setThreadView('graph');
        }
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
                const open = node('button', job.input.query, 'glass-btn thread-history-open');
                open.type = 'button';
                open.addEventListener('click', async () => {
                    const replay = newView(job.input.query);
                    try {
                        const item = await (await request(`/${encodeURIComponent(job.jobId)}`, { signal: replay })).json();
                        await observe(item, replay);
                    } catch (error) { showError(error, replay); }
                });

                const meta = node('div', undefined, 'thread-history-meta');
                meta.append(
                    node('span', labels[job.status] ?? job.status, `thread-status-badge status-${job.status}`),
                    node('span', new Date(job.startedAt).toLocaleString()),
                    node('span', job.input.scope === 'all' ? `全库（${job.input.diaries.length} 个索引）` : job.input.diaries.join('、'))
                );
                row.append(open, meta);
                list.append(row);
            }
            if (!list.children.length) list.append(node('p', '没有匹配的历史记录。', 'small-text'));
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

    const syncRememberedIndices = () => {
        remembered = new Set([...el('diaries').querySelectorAll('input:checked')].map(input => input.value));
    };

    el('index-all')?.addEventListener('click', () => {
        el('diaries').querySelectorAll('label:not([hidden]) input[type="checkbox"]').forEach(box => {
            box.checked = true;
        });
        syncRememberedIndices();
    });

    el('index-clear')?.addEventListener('click', () => {
        el('diaries').querySelectorAll('input[type="checkbox"]').forEach(box => {
            box.checked = false;
        });
        syncRememberedIndices();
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
            list.replaceChildren(node('p', folders ? 'Memo 目录为空。' : 'Memo 目录尚未加载，请刷新左侧文件夹列表后重试。', 'small-text'));
            return;
        }
        list.replaceChildren(...folders.map(name => {
            const label = node('label');
            const box = node('input');
            Object.assign(box, { type: 'checkbox', value: name, checked: remembered ? remembered.has(name) : name === currentFolder });
            box.addEventListener('change', syncRememberedIndices);
            label.append(box, document.createTextNode(name));
            return label;
        }));
        filterIndices();
    }

    const updateSubsCount = () => {
        const countEl = el('subs-count');
        const count = el('subs').children.length;
        if (countEl) countEl.textContent = `(${count}/8)`;
        el('add').disabled = count >= 8;
    };

    el('open').addEventListener('click', () => {
        dialog.showModal();
        renderScope();
        updateSubsCount();
        el('query').focus();
    });
    el('scope').addEventListener('change', renderScope);

    el('close-config').addEventListener('click', () => dialog.close());
    el('add').addEventListener('click', () => {
        const parent = el('subs');
        if (parent.children.length >= 8) return;
        const row = node('div', undefined, 'thread-sub');
        const textLabel = node('label', '副查询内容');
        const input = node('input', undefined, 'glass-input');
        input.maxLength = 2000;
        input.placeholder = '补充线索或子问题...';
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
        remove.addEventListener('click', () => {
            row.remove();
            updateSubsCount();
        });
        row.append(textLabel, weightLabel, remove);
        parent.append(row);
        updateSubsCount();
        input.focus();
    });

    el('back').addEventListener('click', () => {
        if (readerState.hasGraph && !el('overlay').hidden) {
            setThreadView('graph');
            return;
        }
        view?.abort();
        el('overlay').hidden = true;
        if ('empty' in network.dataset) {
            network.style.display = 'none';
            delete network.dataset.empty;
            el('open').focus();
        } else {
            byId('network-history').focus();
        }
    });

    el('history').addEventListener('click', history);
    el('overlay-history').addEventListener('click', history);
    el('history-form').addEventListener('submit', event => {
        event.preventDefault();
        history();
        el('history-q').focus();
    });
    el('more').addEventListener('click', () => {
        if (nextOffset != null) void loadHistory(view.signal, nextOffset);
    });

    el('form').addEventListener('submit', async event => {
        event.preventDefault();
        const query = el('query').value.trim();
        if (!query) {
            el('form-error').textContent = '请输入主查询。';
            return;
        }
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
            const job = await (await request('', {
                method: 'POST',
                signal,
                body: { query, subqueries, scope, refresh, ...(scope === 'selected' ? { diaries } : {}) }
            })).json();
            await observe(job, signal);
        } catch (error) {
            showError(error, signal);
        }
    });
})();
