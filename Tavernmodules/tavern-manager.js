// Tavernmodules/tavern-manager.js
// 高级回复 (VCPChatTarven) - 渲染端管理器
// 提供两个 UI:
//   1. 高级回复浮窗（依附在发送按钮附近）：开关每条规则
//   2. 规则管理模态窗：增删改查规则

(function () {
    'use strict';

    const TYPE_LABELS = {
        system_suffix: '系统提示词',
        user_suffix: '用户消息',
        context_inject: '上下文注入'
    };

    const SCOPE_LABELS = {
        global: '全局',
        agent: '单聊',
        group: '群聊'
    };

    const UI_STATE_KEY = 'vcp_tavern_manager_ui_v1';
    const MAX_TREE_DEPTH = 8, RESIZER_MIN = 180, RESIZER_MAX = 480, MIN_EDIT_WIDTH = 280, RESIZER_WIDTH = 6, RESIZER_FALLBACK = 260;
    const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
    const SVG_DOWN = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 6 8 10 12 6"></polyline></svg>';
    const SVG_RIGHT = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 4 10 8 6 12"></polyline></svg>';
    const SVG_INDENT = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="3" y1="4" x2="13" y2="4"></line><line x1="7" y1="8" x2="13" y2="8"></line><line x1="7" y1="12" x2="13" y2="12"></line><polyline points="3 6.5 5 8 3 9.5"></polyline></svg>';
    const SVG_OUTDENT = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="3" y1="4" x2="13" y2="4"></line><line x1="7" y1="8" x2="13" y2="8"></line><line x1="7" y1="12" x2="13" y2="12"></line><polyline points="5 6.5 3 8 5 9.5"></polyline></svg>';

    const hasOwn = (o, k) => Boolean(o) && Object.prototype.hasOwnProperty.call(o, k);
    const isSafeId = (id) => typeof id === 'string' && id.length > 0 && !FORBIDDEN_KEYS.has(id);
    const isOfficialRule = (r) => Boolean(r && (r.source === 'official' || r.isBuiltin === true));
    const nullMap = () => Object.create(null);
    const defaultUiState = () => ({ version: 1, view: 'custom', listWidth: null, tree: { order: [], parentById: nullMap(), collapsedById: nullMap() } });
    const cloneSafeMap = (src, keep) => {
        const out = nullMap();
        if (src && typeof src === 'object') {
            for (const k of Object.keys(src)) {
                if (isSafeId(k) && hasOwn(src, k) && keep(k, src[k])) out[k] = src[k];
            }
        }
        return out;
    };
    const toPlainMap = (src) => Object.assign({}, cloneSafeMap(src, () => true));

    function sanitizeTree(rawTree, customIds = null) {
        const src = (rawTree && typeof rawTree === 'object') ? rawTree : {};
        const filterByIds = Array.isArray(customIds);
        const rawOrder = Array.isArray(src.order) ? src.order.filter(isSafeId) : [];
        const uniqueIds = filterByIds ? [...new Set(customIds.filter(isSafeId))] : rawOrder;
        const idSet = new Set(uniqueIds);
        const order = [];
        const seen = new Set();
        for (const id of [...rawOrder, ...uniqueIds]) {
            if (isSafeId(id) && (!filterByIds || idSet.has(id)) && !seen.has(id)) { seen.add(id); order.push(id); }
        }
        const parentById = cloneSafeMap(src.parentById, (c, p) => (!filterByIds || idSet.has(c)) && isSafeId(p) && (!filterByIds || idSet.has(p)) && p !== c);
        if (!filterByIds) {
            for (const c of Object.keys(parentById)) {
                if (!seen.has(c)) { seen.add(c); order.push(c); }
                if (!seen.has(parentById[c])) { seen.add(parentById[c]); order.push(parentById[c]); }
            }
        }
        // Deterministically break cycles by promoting the first node hitting a cycle back to root.
        for (const id of order) {
            const path = new Set([id]);
            for (let cur = parentById[id]; cur; cur = parentById[cur]) {
                if (path.has(cur)) { delete parentById[id]; break; }
                path.add(cur);
            }
        }
        const hasChild = new Set(Object.values(parentById));
        const collapsedById = cloneSafeMap(src.collapsedById, (id, v) => hasChild.has(id) && v === true);
        return { order, parentById, collapsedById };
    }

    const normalizeListWidth = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0)
        ? Math.max(RESIZER_MIN, Math.min(RESIZER_MAX, Math.round(v)))
        : null;

    function loadUiState() {
        const fallback = defaultUiState();
        try {
            const raw = window.localStorage?.getItem?.(UI_STATE_KEY);
            const parsed = raw ? JSON.parse(raw) : null;
            if (!parsed || typeof parsed !== 'object') return fallback;
            const rt = (parsed.tree && typeof parsed.tree === 'object') ? parsed.tree : {};
            return {
                version: 1,
                view: parsed.view === 'official' ? 'official' : 'custom',
                listWidth: normalizeListWidth(parsed.listWidth),
                tree: sanitizeTree(rt, null),
            };
        } catch {
            return fallback;
        }
    }

    function saveUiState(state) {
        try {
            if (!window.localStorage?.setItem) return;
            const s = state || defaultUiState();
            const t = s.tree || defaultUiState().tree;
            window.localStorage.setItem(UI_STATE_KEY, JSON.stringify({
                version: 1,
                view: s.view === 'official' ? 'official' : 'custom',
                listWidth: normalizeListWidth(s.listWidth),
                tree: { order: (Array.isArray(t.order) ? t.order : []).filter(isSafeId), parentById: toPlainMap(t.parentById), collapsedById: toPlainMap(t.collapsedById) },
            }));
        } catch { /* ignore private mode / quota errors */ }
    }

    function buildCustomTreeModel(customRules, rawTree) {
        const byId = nullMap();
        const customIds = [];
        for (const r of (Array.isArray(customRules) ? customRules : [])) {
            if (r && isSafeId(r.id) && !hasOwn(byId, r.id)) { byId[r.id] = r; customIds.push(r.id); }
        }
        const cleanTree = sanitizeTree(rawTree, customIds);
        const children = nullMap();
        children[''] = [];
        for (const id of cleanTree.order) {
            const pk = cleanTree.parentById[id] || '';
            (children[pk] || (children[pk] = [])).push(id);
        }
        const heightById = nullMap();
        const calcHeight = (id) => hasOwn(heightById, id) ? heightById[id] : (heightById[id] = Math.max(-1, ...(children[id] || []).map(calcHeight)) + 1);
        cleanTree.order.forEach(calcHeight);
        const rows = [];
        const walk = (pk, depth) => {
            const sibs = children[pk] || [];
            sibs.forEach((id, i) => {
                const hasChildren = Boolean(children[id]?.length);
                const collapsed = hasChildren && cleanTree.collapsedById[id] === true;
                const prevSiblingId = i > 0 ? sibs[i - 1] : null;
                const subtreeHeight = heightById[id] || 0;
                const parentId = pk || null;
                rows.push({
                    rule: byId[id], id, depth, visualDepth: Math.min(depth, MAX_TREE_DEPTH),
                    parentId, prevSiblingId, hasChildren, collapsed, subtreeHeight,
                    canIndent: Boolean(prevSiblingId) && depth + 1 + subtreeHeight <= MAX_TREE_DEPTH,
                    canOutdent: Boolean(parentId),
                });
                if (hasChildren && !collapsed) walk(id, depth + 1);
            });
        };
        walk('', 0);
        return { rows, byId, cleanTree, childrenByParent: children, heightById };
    }

    function traceParent(parentById, id, target = null) {
        const seen = new Set([id]);
        let depth = 0;
        for (let cur = parentById[id]; cur && !seen.has(cur); cur = parentById[cur]) {
            if (target !== null && cur === target) return true;
            seen.add(cur);
            depth += 1;
        }
        return target !== null ? false : depth;
    }

    function moveTreeNode(rawTree, customRules, draggedId, targetId, zone) {
        const model = buildCustomTreeModel(customRules, rawTree);
        const clean = model.cleanTree;
        if (!isSafeId(draggedId) || !isSafeId(targetId) || draggedId === targetId) return { changed: false, tree: clean, reason: 'invalid' };
        if (zone !== 'before' && zone !== 'inside' && zone !== 'after') return { changed: false, tree: clean, reason: 'invalid_zone' };
        if (!hasOwn(model.byId, draggedId) || !hasOwn(model.byId, targetId)) return { changed: false, tree: clean, reason: 'missing' };
        if (traceParent(clean.parentById, targetId, draggedId)) return { changed: false, tree: clean, reason: 'cycle' };

        const draggedHeight = model.heightById[draggedId] || 0;
        const nextParent = cloneSafeMap(clean.parentById, () => true);
        let anchorId = targetId, placeAfter = zone === 'after';

        if (zone === 'inside') {
            if (traceParent(clean.parentById, targetId) + 1 + draggedHeight > MAX_TREE_DEPTH) return { changed: false, tree: clean, reason: 'max_depth' };
            nextParent[draggedId] = targetId;
            placeAfter = true;
            const kids = (model.childrenByParent[targetId] || []).filter(k => k !== draggedId);
            if (kids.length) anchorId = kids[kids.length - 1];
        } else {
            const newParentId = clean.parentById[targetId] || null;
            const oldDepth = traceParent(clean.parentById, draggedId);
            const newDepth = newParentId ? traceParent(clean.parentById, newParentId) + 1 : 0;
            // Allow outdenting / keeping depth on legacy over-deep nodes so users can recover them.
            if (newDepth > oldDepth && newDepth + draggedHeight > MAX_TREE_DEPTH) return { changed: false, tree: clean, reason: 'max_depth' };
            if (newParentId) nextParent[draggedId] = newParentId; else delete nextParent[draggedId];
        }

        const nextOrder = clean.order.filter(x => x !== draggedId);
        const idx = nextOrder.indexOf(anchorId);
        if (idx === -1) nextOrder.push(draggedId); else nextOrder.splice(placeAfter ? idx + 1 : idx, 0, draggedId);
        const base = sanitizeTree(rawTree, null);
        const customSet = new Set(clean.order);
        let cursor = 0;
        const mergedOrder = base.order.map(id => (customSet.has(id) ? nextOrder[cursor++] : id));
        while (cursor < nextOrder.length) mergedOrder.push(nextOrder[cursor++]);
        const mergedParent = cloneSafeMap(base.parentById, () => true);
        if (hasOwn(nextParent, draggedId)) mergedParent[draggedId] = nextParent[draggedId];
        else delete mergedParent[draggedId];
        const mergedCollapsed = cloneSafeMap(base.collapsedById, () => true);
        if (zone === 'inside') delete mergedCollapsed[targetId];
        const nextTree = sanitizeTree({ order: mergedOrder, parentById: mergedParent, collapsedById: mergedCollapsed }, null);
        const nextModel = buildCustomTreeModel(customRules, nextTree);
        const sameVisible = model.rows.length === nextModel.rows.length
            && model.rows.every((r, i) => r.id === nextModel.rows[i].id && r.parentId === nextModel.rows[i].parentId && r.collapsed === nextModel.rows[i].collapsed);
        return { changed: !sameVisible, tree: sameVisible ? base : nextTree, reason: 'ok' };
    }

    function indentTreeNode(rawTree, customRules, id) {
        const model = buildCustomTreeModel(customRules, rawTree);
        const row = model.rows.find(r => r.id === id);
        return (row && row.canIndent && row.prevSiblingId)
            ? moveTreeNode(rawTree, customRules, id, row.prevSiblingId, 'inside')
            : { changed: false, tree: sanitizeTree(rawTree, null) };
    }

    function outdentTreeNode(rawTree, customRules, id) {
        const model = buildCustomTreeModel(customRules, rawTree);
        const row = model.rows.find(r => r.id === id);
        return (row && row.canOutdent && row.parentId)
            ? moveTreeNode(rawTree, customRules, id, row.parentId, 'after')
            : { changed: false, tree: sanitizeTree(rawTree, null) };
    }

    function removeNodePromoteChildren(rawTree, id) {
        const base = sanitizeTree(rawTree, null);
        const promotedParent = base.parentById[id] || null;
        const nextParent = nullMap();
        for (const childId of Object.keys(base.parentById)) {
            if (childId === id) continue;
            const p = base.parentById[childId];
            if (p === id) { if (promotedParent) nextParent[childId] = promotedParent; } else nextParent[childId] = p;
        }
        const nextCollapsed = cloneSafeMap(base.collapsedById, k => k !== id);
        return sanitizeTree({ order: base.order.filter(x => x !== id), parentById: nextParent, collapsedById: nextCollapsed }, null);
    }

    function appendNewRuleToTree(rawTree, prevCustomIds, newId) {
        const base = sanitizeTree(rawTree, null);
        const order = [...base.order];
        const seen = new Set(order);
        for (const id of [...(Array.isArray(prevCustomIds) ? prevCustomIds : []), newId]) {
            if (isSafeId(id) && !seen.has(id)) { seen.add(id); order.push(id); }
        }
        return { order, parentById: base.parentById, collapsedById: base.collapsedById };
    }

    function getApi() {
        return window.chatAPI || window.electronAPI;
    }

    function escapeHtml(s) {
        if (s == null) return '';
        return String(s).replace(/[&<>"']/g, ch => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        })[ch]);
    }

    function makeIconBtn(svgPath, title) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'tavern-icon-btn';
        btn.title = title || '';
        btn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${svgPath}</svg>`;
        return btn;
    }

    const TavernManager = {
        store: { version: 1, rules: [] },
        popoverRules: null,
        popoverEl: null,
        popoverAnchorEl: null,
        modalEl: null,
        floatingHandle: null,
        selectedRuleId: null,
        uiState: defaultUiState(),
        _storeWriteChain: Promise.resolve(),
        _draggedRuleId: null,
        _resizerHandle: null,
        _layoutObserver: null,
        _resizerDragStyles: null,
        _resizerEl: null,
        _resizerDblClickHandler: null,
        _outsideClickHandler: null,
        _modalVisibilityHandler: null,

        async init() {
            await this.loadStore();
            // 监听全局点击关闭浮窗
            this._outsideClickHandler = (e) => {
                if (!this.popoverEl) return;
                if (this.popoverEl.contains(e.target)) return;
                if (this.popoverAnchorEl?.contains(e.target)) return;
                this.hidePopover();
            };
            console.log('[TavernManager] Initialized.');
        },

        _enqueueStoreWrite(task) {
            const run = this._storeWriteChain.then(task, task);
            this._storeWriteChain = run.catch(() => {});
            return run;
        },

        loadStore() {
            return this._enqueueStoreWrite(async () => {
                const api = getApi();
                if (!api?.tavernGetRules) {
                    console.warn('[TavernManager] tavernGetRules API not available.');
                    this.store = { version: 1, rules: [] };
                    return;
                }
                try {
                    const result = await api.tavernGetRules();
                    if (result && result.success && result.store) {
                        this.store = result.store;
                    } else {
                        this.store = { version: 1, rules: [] };
                    }
                } catch (error) {
                    console.error('[TavernManager] Failed to load tavern rules:', error);
                    this.store = { version: 1, rules: [] };
                }
            });
        },

        async _saveStoreUnlocked(store = this.store) {
            const api = getApi();
            if (!api?.tavernSaveRules) return { success: false, error: 'API unavailable' };
            try {
                const result = await api.tavernSaveRules(store);
                if (result && result.success && result.store) {
                    this.store = result.store;
                }
                return result;
            } catch (error) {
                console.error('[TavernManager] Failed to save tavern rules:', error);
                return { success: false, error: error.message };
            } finally {
                if (store && typeof store === 'object') {
                    delete store.unhideOfficialKeys;
                    delete store.hideOfficialKeys;
                }
            }
        },

        saveStore() {
            return this._enqueueStoreWrite(() => this._saveStoreUnlocked());
        },

        // ====================== Popover ======================
        getConversationOwner() {
            const value = window.VCPStateChannels?.get?.('conversation.current')?.get?.();
            return value?.itemId && ['agent', 'group'].includes(value.itemType)
                ? { type: value.itemType, id: value.itemId } : null;
        },

        async togglePopover(anchorEl) {
            if (this.popoverEl) {
                const sameAnchor = !anchorEl || anchorEl === this.popoverAnchorEl;
                this.hidePopover();
                // 同一入口再次触发 = 关闭；换了入口（加号 ↔ 发送按钮）则在新的一侧重新打开
                if (sameAnchor) return;
            }
            const owner = this.getConversationOwner();
            await this.loadStore();
            this.overrideOwner = owner;
            let popoverRules = null;
            if (owner && getApi()?.resolveConversationContext) {
                const snapshot = await getApi().resolveConversationContext(owner);
                const current = this.getConversationOwner();
                if (current?.id !== owner.id || current?.type !== owner.type) return;
                if (!snapshot?.success) {
                    window.uiHelperFunctions?.showToastNotification?.(snapshot?.error || '读取覆盖失败', 'error');
                    return;
                }
                popoverRules = Array.isArray(snapshot.rules) ? snapshot.rules : [];
            }
            this.showPopover(anchorEl, popoverRules);
        },

        showPopover(anchorEl, popoverRules = null) {
            this.hidePopover();
            this.popoverRules = Array.isArray(popoverRules) ? popoverRules : null;
            const popover = document.createElement('div');
            popover.className = 'tavern-popover';
            popover.id = 'tavernPopover';
            popover.setAttribute('role', 'dialog');
            popover.setAttribute('aria-label', '高级回复');
            const hasPendingOfficialUpdate = (this.store.rules || []).some(r => r && r.hasOfficialUpdate === true);
            popover.innerHTML = `
                <div class="tavern-popover-header">
                    <span class="tavern-popover-title">${this.overrideOwner ? '高级回复 · 当前对象覆盖' : '高级回复 · 全局默认'}</span>
                    <div class="tavern-popover-actions">
                        <button type="button" class="tavern-icon-btn" data-action="close" title="关闭">
                            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                        </button>
                    </div>
                </div>
                <div class="tavern-popover-search">
                    <span class="tavern-popover-search-icon">
                        <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
                    </span>
                    <input type="text" class="tavern-popover-search-input" placeholder="搜索规则名称或标签..." spellcheck="false" autocomplete="off">
                    <button type="button" class="tavern-popover-search-clear" title="清空搜索" aria-label="清空搜索">×</button>
                </div>
                <div class="tavern-popover-runtime" hidden></div>
                <div class="tavern-popover-body"></div>
                <div class="tavern-popover-footer">
                    <span>开启的规则将用于下一次回复</span>
                    <button type="button" data-action="manage">管理规则${hasPendingOfficialUpdate ? '<span class="tavern-update-dot" title="有已定制的官方规则存在上游更新"></span>' : ''}</button>
                </div>
            `;
            document.body.appendChild(popover);
            this.popoverEl = popover;
            this.popoverAnchorEl = anchorEl || null;
            this.popoverAnchorEl?.setAttribute('aria-expanded', 'true');
            this.popoverAnchorEl?.setAttribute('aria-controls', 'tavernPopover');

            const searchInput = popover.querySelector('.tavern-popover-search-input');
            const clearBtn = popover.querySelector('.tavern-popover-search-clear');
            searchInput.addEventListener('input', () => {
                const val = searchInput.value;
                clearBtn.style.display = val ? 'inline-flex' : 'none';
                this._renderPopoverList(val);
            });
            clearBtn.addEventListener('click', () => {
                searchInput.value = '';
                clearBtn.style.display = 'none';
                searchInput.focus();
                this._renderPopoverList('');
            });
            searchInput.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') {
                    if (searchInput.value) {
                        e.stopPropagation();
                        searchInput.value = '';
                        clearBtn.style.display = 'none';
                        this._renderPopoverList('');
                    }
                }
            });

            this._renderPopoverList();

            // 按钮负责触发，整个输入框负责定位和宽度。
            this._positionPopover(anchorEl);
            this._repositionPopover = () => this._positionPopover(this.popoverAnchorEl);
            window.addEventListener('resize', this._repositionPopover);
            const composer = anchorEl?.closest('.chat-input-card');
            if (composer && typeof ResizeObserver !== 'undefined') {
                this._composerResizeObserver = new ResizeObserver(this._repositionPopover);
                this._composerResizeObserver.observe(composer);
            }

            // 事件
            popover.querySelector('[data-action="close"]').addEventListener('click', () => this.hidePopover());
            popover.querySelector('[data-action="manage"]').addEventListener('click', () => {
                this.hidePopover();
                this.openManagerModal();
            });

            // 延迟挂载外部点击监听，避免立刻被自己触发
            setTimeout(() => {
                document.addEventListener('mousedown', this._outsideClickHandler, true);
            }, 0);
        },

        hidePopover() {
            if (this._repositionPopover) {
                window.removeEventListener('resize', this._repositionPopover);
                this._repositionPopover = null;
            }
            this._composerResizeObserver?.disconnect();
            this._composerResizeObserver = null;
            if (this.popoverAnchorEl) {
                this.popoverAnchorEl.setAttribute('aria-expanded', 'false');
                this.popoverAnchorEl.removeAttribute('aria-controls');
                this.popoverAnchorEl = null;
            }
            if (this.popoverEl) {
                this.popoverEl.remove();
                this.popoverEl = null;
            }
            this.popoverRules = null;
            document.removeEventListener('mousedown', this._outsideClickHandler, true);
        },

        _positionPopover(anchorEl) {
            if (!this.popoverEl) return;
            const popover = this.popoverEl;
            const viewportMargin = 8;
            const composerGap = 4;
            // 半宽模式下的最小宽度，避免窄窗口里标签被挤没
            const minHalfWidth = 320;
            const composer = anchorEl?.closest('.chat-input-card') || anchorEl;
            const rect = composer?.getBoundingClientRect();
            if (rect) {
                // 根据触发按钮位于输入框的左/右半边，决定浮窗贴左还是贴右
                const anchorRect = anchorEl?.getBoundingClientRect();
                const alignRight = !!anchorRect
                    && (anchorRect.left + anchorRect.width / 2) > (rect.left + rect.width / 2);
                popover.classList.toggle('tavern-popover--right', alignRight);

                const maxWidth = Math.min(rect.width, window.innerWidth - viewportMargin * 2);
                const width = Math.min(maxWidth, Math.max(minHalfWidth, rect.width / 2));
                const availableHeight = Math.max(80, rect.top - viewportMargin - composerGap);
                popover.style.width = `${width}px`;
                popover.style.maxHeight = `${availableHeight}px`;
                this._syncRuntimePadding();
                const top = Math.max(viewportMargin, rect.top - popover.offsetHeight - composerGap);
                const preferredLeft = alignRight ? rect.right - width : rect.left;
                const left = Math.max(viewportMargin, Math.min(preferredLeft, window.innerWidth - width - viewportMargin));
                popover.style.top = `${top}px`;
                popover.style.left = `${left}px`;
            } else {
                popover.style.right = '20px';
                popover.style.bottom = '80px';
                this._syncRuntimePadding();
            }
        },

        _syncRuntimePadding() {
            if (!this.popoverEl) return;
            const runtimeSlot = this.popoverEl.querySelector('.tavern-popover-runtime');
            const body = this.popoverEl.querySelector('.tavern-popover-body');
            if (!runtimeSlot || runtimeSlot.hidden || !body) return;
            runtimeSlot.style.paddingRight = '';
            const runtimeRow = runtimeSlot.querySelector('.tavern-rule-row');
            const bodyRow = body.querySelector('.tavern-rule-row');
            if (runtimeRow && bodyRow) {
                const deltaRight = runtimeRow.getBoundingClientRect().right - bodyRow.getBoundingClientRect().right;
                if (Math.abs(deltaRight) > 0.2) {
                    runtimeSlot.style.paddingRight = `${4 + deltaRight}px`;
                    return;
                }
            }
            const scrollbarGap = body.offsetWidth - body.clientWidth;
            if (scrollbarGap > 0) {
                runtimeSlot.style.paddingRight = `${4 + scrollbarGap}px`;
            }
        },

        _syncPopoverUpdateDot() {
            if (!this.popoverEl) return;
            const manageBtn = this.popoverEl.querySelector('.tavern-popover-footer [data-action="manage"]');
            if (!manageBtn) return;
            const hasPending = (this.store.rules || []).some(r => r && r.hasOfficialUpdate === true);
            const existingDot = manageBtn.querySelector('.tavern-update-dot');
            if (hasPending && !existingDot) {
                const dot = this.popoverEl.ownerDocument.createElement('span');
                dot.className = 'tavern-update-dot';
                dot.title = '有已定制的官方规则存在上游更新';
                manageBtn.appendChild(dot);
            } else if (!hasPending && existingDot) {
                existingDot.remove();
            }
        },

        _renderPopoverList(query = '') {
            if (!this.popoverEl) return;
            this._syncPopoverUpdateDot();
            const body = this.popoverEl.querySelector('.tavern-popover-body');
            let runtimeSlot = this.popoverEl.querySelector('.tavern-popover-runtime');
            if (!runtimeSlot && body?.parentNode) {
                runtimeSlot = this.popoverEl.ownerDocument.createElement('div');
                runtimeSlot.className = 'tavern-popover-runtime';
                runtimeSlot.hidden = true;
                body.parentNode.insertBefore(runtimeSlot, body);
            }
            const setRuntimeVisible = (visible) => {
                if (!runtimeSlot) return;
                if (!visible) runtimeSlot.innerHTML = '';
                runtimeSlot.hidden = !visible;
            };
            const syncPopoverPosition = () => {
                if (this.popoverAnchorEl) this._positionPopover(this.popoverAnchorEl);
                else this._syncRuntimePadding();
            };
            const rules = Array.isArray(this.popoverRules) ? this.popoverRules : (this.store.rules || []);
            if (rules.length === 0) {
                setRuntimeVisible(false);
                body.innerHTML = `
                    <div class="tavern-popover-empty">
                        <div>还没有任何规则</div>
                        <button type="button" data-action="open-manage">添加第一条规则</button>
                    </div>
                `;
                const openBtn = body.querySelector('[data-action="open-manage"]');
                if (openBtn) openBtn.addEventListener('click', () => {
                    this.hidePopover();
                    this.openManagerModal();
                });
                syncPopoverPosition();
                return;
            }

            const q = (query || '').trim().toLowerCase();
            const filteredRules = rules.filter(rule => {
                if (!q) return true;
                const name = (rule.name || '').toLowerCase();
                const typeText = (rule.runtimeSwitch ? '请求开关' : (TYPE_LABELS[rule.type] || rule.type || '')).toLowerCase();
                const scopeText = (SCOPE_LABELS[rule.scope || 'global'] || rule.scope || '').toLowerCase();
                const builtinText = rule.isBuiltin ? '官方预置' : '';
                return name.includes(q) || typeText.includes(q) || scopeText.includes(q) || builtinText.includes(q);
            });

            if (filteredRules.length === 0) {
                setRuntimeVisible(false);
                body.innerHTML = `
                    <div class="tavern-popover-empty">
                        <div>未找到匹配的规则</div>
                    </div>
                `;
                syncPopoverPosition();
                return;
            }

            // runtimeSwitch 规则固定分封在顶部独立槽，不随开启/关闭分组跳动，亦不挤占下方普通规则流。
            const runtimeRules = filteredRules.filter(rule => rule.runtimeSwitch === true);
            const normalRules = filteredRules.filter(rule => rule.runtimeSwitch !== true);
            // 仅排序过滤后的普通规则显示副本，不改变存储及规则执行顺序。
            // 与开关保持一致：只有 enabled === false 才视为关闭；同组保留原顺序。
            normalRules.sort((a, b) => Number(a.enabled === false) - Number(b.enabled === false));

            if (runtimeSlot) runtimeSlot.innerHTML = '';
            body.innerHTML = '';

            const appendRuleRow = (rule, container) => {
                // 仅捕获 ID;saveStore 后 this.store 会被整体替换,
                // 闭包里直接持有 rule 引用会指向"游魂对象",改了也不会被持久化
                const ruleId = rule.id;
                const row = document.createElement('div');
                row.className = rule.runtimeSwitch ? 'tavern-rule-row tavern-runtime-row' : 'tavern-rule-row';
                row.setAttribute('role', 'option');
                row.setAttribute('data-rule-id', ruleId);
                const typeTagClass = rule.type === 'system_suffix' ? 'tag-system'
                                    : rule.type === 'user_suffix' ? 'tag-user' : 'tag-context';
                const scopeTagClass = `tag-scope-${rule.scope || 'global'}`;
                row.innerHTML = `
                    <div class="tavern-rule-info">
                        <span class="tavern-rule-name" title="${escapeHtml(rule.name || '未命名规则')}">${escapeHtml(rule.name || '未命名规则')}</span>
                        <div class="tavern-rule-meta">
                            <span class="tavern-rule-tag ${typeTagClass}">${rule.runtimeSwitch ? '请求开关' : escapeHtml(TYPE_LABELS[rule.type] || rule.type)}</span>
                            <span class="tavern-rule-tag ${scopeTagClass}">${SCOPE_LABELS[rule.scope || 'global']}</span>
                            ${rule.type === 'context_inject' ? `<span class="tavern-rule-tag">${rule.role === 'assistant' ? 'AI' : '用户'} · 深度 ${rule.depth || 0}</span>` : ''}
                            ${rule.isBuiltin ? '<span class="tavern-rule-tag tag-builtin">官方预置</span>' : ''}
                        </div>
                    </div>
                    <label class="tavern-switch">
                        <input type="checkbox" ${rule.enabled !== false ? 'checked' : ''}>
                        <span class="tavern-slider"></span>
                    </label>
                `;
                const checkbox = row.querySelector('input[type="checkbox"]');
                if (this.overrideOwner) {
                    row.querySelector('.tavern-switch').remove();
                    const capsule = document.createElement('div');
                    capsule.className = 'tavern-override-capsule';
                    capsule.setAttribute('role', 'radiogroup');
                    capsule.setAttribute('aria-label', `${rule.name || '规则'}的局部覆盖`);
                    const values = ['inherit', 'true', 'false'];
                    const labels = ['全局', '开启', '关闭'];
                    let selected = rule.overrideEnabled == null ? 'inherit' : String(rule.overrideEnabled);
                    let busy = false;
                    const buttons = values.map((value, index) => {
                        const button = document.createElement('button');
                        button.type = 'button';
                        button.className = 'tavern-override-segment';
                        button.dataset.value = value;
                        button.setAttribute('role', 'radio');
                        button.textContent = labels[index];
                        button.title = index === 0
                            ? `跟随全局：当前${rule.globalEnabled ? '开启' : '关闭'}`
                            : `仅当前对象${labels[index]}`;
                        capsule.appendChild(button);
                        return button;
                    });
                    const paint = value => {
                        capsule.dataset.value = value;
                        capsule.dataset.globalEnabled = String(rule.globalEnabled === true);
                        buttons[0].title = `全局当前${rule.globalEnabled ? '开启' : '关闭'}；` +
                            (value === 'inherit' ? '再次点击切换全局开关，影响所有跟随者' : '点击切换为跟随全局，不修改全局开关');
                        buttons[0].setAttribute('aria-label', buttons[0].title);
                        capsule.style.setProperty('--segment-index', values.indexOf(value));
                        buttons.forEach((button, index) => {
                            const checked = values[index] === value;
                            button.setAttribute('aria-checked', String(checked));
                            button.tabIndex = checked ? 0 : -1;
                        });
                    };
                    const owner = { ...this.overrideOwner };
                    const choose = async (value, activate = false) => {
                        const toggleGlobal = activate && value === 'inherit' && selected === 'inherit';
                        if (busy || value === selected && !toggleGlobal) return;
                        busy = true;
                        paint(value);
                        capsule.setAttribute('aria-busy', 'true');
                        buttons.forEach(button => { button.setAttribute('aria-disabled', 'true'); });
                        try {
                            const result = toggleGlobal
                                ? await this._enqueueStoreWrite(async () => {
                                    const res = await getApi().tavernToggleRuleEnabled(rule.overrideKey);
                                    if (!res?.success) return res;
                                    const globalRule = res.store?.rules?.find(r =>
                                        `${r.source}:${r.id}` === rule.overrideKey);
                                    if (!globalRule) return { success: false, error: '全局规则回执缺失，请重新打开浮窗' };
                                    this.store = res.store;
                                    return { ...res, globalRule };
                                })
                                : await getApi().updateConversationOverride(owner, {
                                    kind: 'rule', key: rule.overrideKey,
                                    value: value === 'inherit' ? null : value === 'true',
                                });
                            if (!result?.success) throw new Error(result?.error || '保存失败');
                            if (toggleGlobal) {
                                rule.globalEnabled = result.globalRule.enabled !== false;
                                this._syncManagerEnabledState(result.globalRule.id, rule.globalEnabled);
                            }
                            selected = value;
                            rule.overrideEnabled = value === 'inherit' ? null : value === 'true';
                            rule.enabled = rule.overrideEnabled == null ? rule.globalEnabled : rule.overrideEnabled;
                            window.dispatchEvent(new CustomEvent('vcp-conversation-overrides-changed', { detail: { owner } }));
                        } catch (error) {
                            window.uiHelperFunctions?.showToastNotification?.(error.message, 'error');
                        } finally {
                            busy = false;
                            paint(selected);
                            capsule.removeAttribute('aria-busy');
                            buttons.forEach(button => { button.removeAttribute('aria-disabled'); });
                            if (capsule.contains(document.activeElement)) {
                                buttons[values.indexOf(selected)].focus();
                            }
                        }
                    };
                    buttons.forEach((button, index) => {
                        button.addEventListener('click', () => { void choose(values[index], true); });
                        button.addEventListener('keydown', event => {
                            if (busy) return;
                            let next;
                            if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % 3;
                            else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index + 2) % 3;
                            else if (event.key === 'Home') next = 0;
                            else if (event.key === 'End') next = 2;
                            else return;
                            event.preventDefault();
                            event.stopPropagation();
                            buttons[next].focus();
                            void choose(values[next]);
                        });
                    });
                    paint(selected);
                    row.appendChild(capsule);
                    container.appendChild(row);
                    return;
                }
                row.addEventListener('click', (e) => {
                    if (e.target.closest('.tavern-switch')) return;
                    checkbox.click();
                });
                checkbox.addEventListener('change', async () => {
                    // 防止快速连点引发的并发保存
                    if (checkbox.disabled) return;
                    checkbox.disabled = true;
                    const desired = checkbox.checked;
                    try {
                        const result = await this._enqueueStoreWrite(async () => {
                            const prevRules = Array.isArray(this.store.rules) ? this.store.rules : [];
                            const idx = prevRules.findIndex(r => r && r.id === ruleId);
                            if (idx === -1) return { missing: true };
                            const nextStore = { ...this.store, rules: prevRules.map((r, i) => (i === idx ? { ...r, enabled: desired } : r)) };
                            const saveRes = await this._saveStoreUnlocked(nextStore);
                            if (saveRes?.success && !saveRes.store) this.store = nextStore;
                            return saveRes;
                        });
                        if (result?.missing) {
                            // 规则已被外部删除,直接刷新一次列表
                            const currentQuery = this.popoverEl?.querySelector('.tavern-popover-search-input')?.value || '';
                            this._renderPopoverList(currentQuery);
                            return;
                        }
                        if (result?.success) {
                            this._syncManagerEnabledState(ruleId, desired);
                        } else {
                            // 保存失败时把开关回滚
                            checkbox.checked = !desired;
                            if (window.uiHelperFunctions?.showToastNotification) {
                                window.uiHelperFunctions.showToastNotification(
                                    `保存失败: ${result?.error || '未知错误'}`,
                                    'error'
                                );
                            }
                        }
                    } catch (err) {
                        checkbox.checked = !desired;
                        console.error('[TavernManager] toggle save failed:', err);
                    } finally {
                        checkbox.disabled = false;
                    }
                });
                container.appendChild(row);
            };

            runtimeRules.forEach(rule => appendRuleRow(rule, runtimeSlot || body));
            setRuntimeVisible(runtimeRules.length > 0);
            normalRules.forEach(rule => appendRuleRow(rule, body));
            syncPopoverPosition();
        },

        // ====================== Manager Modal ======================
        _getCustomRules() {
            return (this.store.rules || []).filter(r => r && !isOfficialRule(r));
        },

        _getOfficialRules() {
            const official = (this.store.rules || []).filter(r => r && isOfficialRule(r));
            return [...official.filter(r => r.runtimeSwitch), ...official.filter(r => !r.runtimeSwitch)];
        },

        _getViewRuleIds(view = this.uiState.view) {
            return view === 'official'
                ? this._getOfficialRules().map(r => r.id)
                : buildCustomTreeModel(this._getCustomRules(), this.uiState.tree).rows.map(r => r.id);
        },

        _switchView(nextView) {
            const view = nextView === 'official' ? 'official' : 'custom';
            if (this.uiState.view === view) return;
            this._clearDragIndicators();
            this.uiState.view = view;
            saveUiState(this.uiState);
            const ids = this._getViewRuleIds(view);
            if (!ids.includes(this.selectedRuleId)) this.selectedRuleId = ids[0] || null;
            this._renderManagerList();
            this._renderManagerEditPanel();
        },

        _clearRowDropState(el) {
            el?.removeAttribute('data-drop-zone');
            el?.classList.remove('tavern-drop-before', 'tavern-drop-inside', 'tavern-drop-after');
        },

        _clearDragIndicators(listEl = null) {
            const list = listEl || this.modalEl?.querySelector?.('[data-role="list"]');
            list?.querySelectorAll('[data-drop-zone], .tavern-drop-before, .tavern-drop-inside, .tavern-drop-after, .is-dragging').forEach(el => {
                this._clearRowDropState(el);
                el.classList.remove('is-dragging');
            });
            this._draggedRuleId = null;
        },

        _findRowEl(list, ruleId) {
            return (list && isSafeId(ruleId)) ? Array.from(list.querySelectorAll('.tavern-manager-list-item')).find(el => el.dataset.id === ruleId) || null : null;
        },

        _restoreTreeFocus(ruleId, preferred = 'row') {
            const list = this.modalEl?.querySelector?.('[data-role="list"]');
            if (!list) return;
            const rowEl = this._findRowEl(list, ruleId);
            if (rowEl) {
                const pick = (act) => {
                    const btn = rowEl.querySelector(`button[data-tree-action="${act}"]`);
                    return (btn && !btn.disabled) ? btn : null;
                };
                const target = preferred === 'toggle' ? (pick('toggle') || rowEl)
                    : preferred === 'indent' ? (pick('indent') || pick('outdent') || rowEl)
                    : preferred === 'outdent' ? (pick('outdent') || pick('indent') || rowEl)
                    : rowEl;
                target.focus?.();
                return;
            }
            (this._findRowEl(list, this.selectedRuleId) || this.modalEl?.querySelector?.(`.tavern-view-tab[data-view="${this.uiState.view}"]`))?.focus?.();
        },

        _applyTreeMutation(nextTree, focusSpec = null) {
            this.uiState.tree = nextTree;
            saveUiState(this.uiState);
            this._renderManagerList();
            if (focusSpec?.ruleId) this._restoreTreeFocus(focusSpec.ruleId, focusSpec.preferred || 'row');
        },

        _getResizerBounds() {
            const layout = this.modalEl?.querySelector?.('.tavern-manager-layout');
            const content = this.modalEl?.querySelector?.('.tavern-modal-content');
            const w = layout?.getBoundingClientRect?.().width || content?.getBoundingClientRect?.().width || 0;
            return { min: RESIZER_MIN, max: w > 0 ? Math.max(RESIZER_MIN, Math.min(RESIZER_MAX, Math.floor(w - MIN_EDIT_WIDTH - RESIZER_WIDTH))) : RESIZER_MAX };
        },

        _applyListWidth(width, bounds = this._getResizerBounds()) {
            const layout = this.modalEl?.querySelector?.('.tavern-manager-layout');
            const handle = this._resizerEl;
            if (!layout) return;
            if (width === null) {
                layout.style.removeProperty('--tavern-list-width');
                ['aria-valuemin', 'aria-valuemax', 'aria-valuenow'].forEach(a => handle?.removeAttribute(a));
                return;
            }
            const clamped = Math.round(Math.max(bounds.min, Math.min(bounds.max, width)));
            layout.style.setProperty('--tavern-list-width', `${clamped}px`);
            if (handle?.hasAttribute('role')) {
                handle.setAttribute('aria-valuemin', String(bounds.min));
                handle.setAttribute('aria-valuemax', String(bounds.max));
                handle.setAttribute('aria-valuenow', String(clamped));
            }
        },

        _restoreResizerDragStyles() {
            const prev = this._resizerDragStyles;
            if (!prev) return;
            this._resizerDragStyles = null;
            prev.body?.classList?.toggle?.('vcp-sidebar-resizing', prev.bodyResizing);
            if (prev.body?.style) { prev.body.style.cursor = prev.cursor; prev.body.style.userSelect = prev.userSelect; }
            prev.handle?.classList?.toggle?.('active', prev.handleActive);
        },

        _mountResizer() {
            this._disposeResizer();
            const layout = this.modalEl?.querySelector?.('.tavern-manager-layout');
            const listPanel = this.modalEl?.querySelector?.('.tavern-manager-list-panel');
            const handle = this.modalEl?.querySelector?.('[data-role="list-resizer"]');
            if (!layout || !listPanel || !handle) return;
            this._resizerEl = handle;
            if (!window.VCPSidebarResizer?.create) {
                if (this.uiState.listWidth !== null) this._applyListWidth(this.uiState.listWidth);
                handle.classList.add('is-static');
                return;
            }

            handle.setAttribute('role', 'separator');
            handle.setAttribute('aria-orientation', 'vertical');
            handle.setAttribute('aria-label', '调整规则列表宽度（双击重置）');
            handle.setAttribute('tabindex', '0');
            if (this.uiState.listWidth !== null) this._applyListWidth(this.uiState.listWidth);

            const eventNames = typeof window.PointerEvent === 'function'
                ? { down: 'pointerdown', move: 'pointermove', up: 'pointerup', cancel: 'pointercancel' }
                : { down: 'mousedown', move: 'mousemove', up: 'mouseup', cancel: 'mouseleave' };
            const getValue = () => {
                if (this.uiState.listWidth !== null) {
                    const b = this._getResizerBounds();
                    return Math.max(b.min, Math.min(b.max, this.uiState.listWidth));
                }
                const w = listPanel.getBoundingClientRect?.().width || 0;
                return w > 0 ? w : RESIZER_FALLBACK;
            };
            this._resizerHandle = window.VCPSidebarResizer.create({
                handle, document, eventNames, getValue,
                getBounds: () => this._getResizerBounds(),
                applyValue: (value, bounds) => this._applyListWidth(value, bounds),
                onActiveChange: (active) => {
                    if (!active) {
                        this._restoreResizerDragStyles();
                        this._applyListWidth(this.uiState.listWidth);
                        return;
                    }
                    const body = document.body;
                    const bounds = this._getResizerBounds();
                    this._resizerDragStyles = {
                        body, handle,
                        bodyResizing: Boolean(body?.classList?.contains?.('vcp-sidebar-resizing')),
                        handleActive: handle.classList.contains('active'),
                        cursor: body?.style?.cursor || '',
                        userSelect: body?.style?.userSelect || '',
                        startRectWidth: listPanel.getBoundingClientRect?.().width || 0,
                        startValue: getValue(),
                        wasClamped: this.uiState.listWidth !== null && this.uiState.listWidth > bounds.max + 0.5,
                    };
                    body?.classList?.add?.('vcp-sidebar-resizing');
                    if (body?.style) { body.style.cursor = 'col-resize'; body.style.userSelect = 'none'; }
                    handle.classList.add('active');
                },
                onCommit: (value, event) => {
                    if (event?.type !== 'keydown') {
                        const drag = this._resizerDragStyles;
                        if (!drag || drag.startRectWidth < 2 || ((this.uiState.listWidth === null || drag.wasClamped) && Math.abs(value - drag.startValue) < 1)) {
                            this._applyListWidth(this.uiState.listWidth);
                            return;
                        }
                    }
                    const b = this._getResizerBounds();
                    this.uiState.listWidth = Math.round(Math.max(b.min, Math.min(b.max, value)));
                    this._applyListWidth(this.uiState.listWidth, b);
                    saveUiState(this.uiState);
                },
            });
            this._resizerDblClickHandler = () => {
                this.uiState.listWidth = null;
                this._applyListWidth(null);
                saveUiState(this.uiState);
            };
            handle.addEventListener('dblclick', this._resizerDblClickHandler);
            if (typeof window.ResizeObserver === 'function') {
                this._layoutObserver = new window.ResizeObserver(() => {
                    if (!this._resizerDragStyles && this.uiState.listWidth !== null) this._applyListWidth(this.uiState.listWidth);
                });
                this._layoutObserver.observe(layout);
            }
        },

        _disposeResizer() {
            this._layoutObserver?.disconnect?.();
            this._layoutObserver = null;
            this._resizerHandle?.dispose?.();
            this._resizerHandle = null;
            if (this._resizerEl && this._resizerDblClickHandler) this._resizerEl.removeEventListener('dblclick', this._resizerDblClickHandler);
            this._resizerDblClickHandler = null;
            this._resizerEl = null;
            this._restoreResizerDragStyles();
        },

        async openManagerModal() {
            this.overrideOwner = null;
            await this.loadStore();
            this.uiState = loadUiState();
            this.selectedRuleId = this._getViewRuleIds(this.uiState.view)[0] || null;
            this._buildManagerModal();
        },

        _buildManagerModal() {
            // 回收旧实例与监听，避免重复打开残留悬浮窗事件
            this.closeManagerModal({ emitVisibilityEvent: false });
            document.getElementById('tavernManagerModal')?.remove();

            const modal = document.createElement('div');
            modal.className = 'modal modal-floating-nonmodal vcp-ui-scope active';
            modal.id = 'tavernManagerModal';
            modal.setAttribute('aria-modal', 'false');
            modal.innerHTML = `
                <div class="modal-content tavern-modal-content">
                    <span class="close-button" data-action="close">×</span>
                    <h2>高级回复 - 全局规则与默认启停</h2>
                    <div class="tavern-manager-layout">
                        <div class="tavern-manager-list-panel">
                            <div class="tavern-view-tabs" role="tablist" aria-label="规则分组视图">
                                <button type="button" class="tavern-view-tab" role="tab" data-view="custom" aria-selected="true">自定义</button>
                                <button type="button" class="tavern-view-tab" role="tab" data-view="official" aria-selected="false">官方</button>
                            </div>
                            <div class="tavern-manager-list-toolbar">
                                <select data-role="new-type">
                                    <option value="system_suffix">系统提示词注入</option>
                                    <option value="user_suffix">用户消息注入</option>
                                    <option value="context_inject">上下文注入</option>
                                </select>
                                <button type="button" data-action="add">新建</button>
                            </div>
                            <input class="tavern-rule-search" type="search" aria-label="搜索当前分组规则" placeholder="搜索规则名称、类型或内容" autocomplete="off">
                            <div class="tavern-manager-list" data-role="list"></div>
                            <div class="tavern-hidden-official-bar" data-role="hidden-official" hidden></div>
                        </div>
                        <div class="tavern-manager-resizer" data-role="list-resizer"></div>
                        <div class="tavern-manager-edit-panel" data-role="edit"></div>
                    </div>
                </div>
            `;
            document.body.appendChild(modal);
            this.modalEl = modal;

            modal.querySelector('[data-action="close"]').addEventListener('click', () => this.closeManagerModal());
            modal.querySelector('[data-action="add"]').addEventListener('click', () => {
                search.value = '';
                this._addNewRule(modal.querySelector('[data-role="new-type"]').value);
            });
            const search = modal.querySelector('.tavern-rule-search');
            search?.addEventListener('input', () => {
                this._renderManagerList();
                list.scrollTop = 0;
            });
            const tabList = modal.querySelector('.tavern-view-tabs');
            tabList.addEventListener('click', (e) => {
                const tab = e.target.closest('.tavern-view-tab[data-view]');
                if (tab) this._switchView(tab.dataset.view);
            });
            tabList.addEventListener('keydown', (e) => {
                if (e.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
                e.preventDefault();
                const nextView = this.uiState.view === 'custom' ? 'official' : 'custom';
                this._switchView(nextView);
                tabList.querySelector(`.tavern-view-tab[data-view="${nextView}"]`)?.focus?.();
            });
            const list = modal.querySelector('[data-role="list"]');
            list.addEventListener('dragleave', (e) => {
                if (!list.contains(e.relatedTarget)) list.querySelectorAll('[data-drop-zone]').forEach(el => this._clearRowDropState(el));
            });

            // 兼容 ui-helpers capture 拦截 .close-button 后仅派发 modal-visibility-changed 的关闭路径
            this._modalVisibilityHandler = (event) => {
                const detail = event.detail || {};
                if (detail.modalId !== 'tavernManagerModal' || detail.active !== false) return;
                if (detail.root && detail.root !== modal) return;
                this.closeManagerModal({ emitVisibilityEvent: false });
            };
            document.addEventListener('modal-visibility-changed', this._modalVisibilityHandler);

            this.floatingHandle = window.VCPFloatingWindow?.attach?.(modal, {
                storageKey: 'vcp_floating_modal_tavernManagerModal',
                minWidth: 640,
                minHeight: 380,
            }) || null;
            this._mountResizer();

            document.dispatchEvent(new CustomEvent('modal-visibility-changed', {
                detail: { modalId: 'tavernManagerModal', active: true, root: modal },
            }));
            this._renderManagerList();
            this._renderManagerEditPanel();
        },

        closeManagerModal({ emitVisibilityEvent = true } = {}) {
            this._disposeResizer();
            this._clearDragIndicators();
            if (this._modalVisibilityHandler) {
                document.removeEventListener('modal-visibility-changed', this._modalVisibilityHandler);
                this._modalVisibilityHandler = null;
            }
            window.VCPTextZoom?.closeAll?.();
            if (this.floatingHandle) { this.floatingHandle.destroy?.(); this.floatingHandle = null; }
            const closingModal = this.modalEl;
            if (closingModal) {
                closingModal.classList.remove('active');
                closingModal.remove();
                this.modalEl = null;
                if (emitVisibilityEvent) {
                    document.dispatchEvent(new CustomEvent('modal-visibility-changed', {
                        detail: { modalId: 'tavernManagerModal', active: false, root: closingModal },
                    }));
                }
            }
        },

        _getDropZone(item, clientY) {
            const rect = item.getBoundingClientRect?.();
            if (!rect?.height) return 'inside';
            const ratio = (clientY - rect.top) / rect.height;
            return ratio < 0.25 ? 'before' : ratio > 0.75 ? 'after' : 'inside';
        },

        _bindCustomRowEvents(item, row, list) {
            const rule = row.rule;
            const getCustomRules = () => this._getCustomRules();
            const isInternalDrag = (e) => {
                const types = e.dataTransfer?.types;
                return Boolean(this._draggedRuleId && types?.length && Array.from(types).includes('application/x-vcp-tavern-rule'));
            };
            const selectRow = () => { this.selectedRuleId = rule.id; this._renderManagerList(); this._renderManagerEditPanel(); };
            item.draggable = true;
            item.addEventListener('click', (e) => { if (!e.target.closest('button')) selectRow(); });
            item.addEventListener('keydown', (e) => {
                if (e.isComposing || e.keyCode === 229 || e.target?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
                if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
                    e.preventDefault();
                    e.stopPropagation();
                    const customRules = getCustomRules();
                    const res = e.key === 'ArrowRight' ? indentTreeNode(this.uiState.tree, customRules, rule.id) : outdentTreeNode(this.uiState.tree, customRules, rule.id);
                    if (!res.changed) return;
                    const focusedBtn = e.target.closest?.('button[data-tree-action]');
                    this._applyTreeMutation(res.tree, { ruleId: rule.id, preferred: focusedBtn ? focusedBtn.dataset.treeAction : 'row' });
                    return;
                }
                if ((e.key === 'Enter' || e.key === ' ') && e.target === item) {
                    e.preventDefault();
                    selectRow();
                    this._restoreTreeFocus(rule.id, 'row');
                }
            });
            item.querySelectorAll('button[data-tree-action]').forEach(btn => {
                btn.draggable = false;
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const action = btn.dataset.treeAction;
                    if (action === 'toggle') {
                        const base = sanitizeTree(this.uiState.tree, null);
                        const nextCollapsed = cloneSafeMap(base.collapsedById, () => true);
                        if (nextCollapsed[rule.id]) delete nextCollapsed[rule.id]; else nextCollapsed[rule.id] = true;
                        this._applyTreeMutation(sanitizeTree({ ...base, collapsedById: nextCollapsed }, null), { ruleId: rule.id, preferred: 'toggle' });
                        return;
                    }
                    const customRules = getCustomRules();
                    const res = action === 'indent' ? indentTreeNode(this.uiState.tree, customRules, rule.id) : outdentTreeNode(this.uiState.tree, customRules, rule.id);
                    if (res.changed) this._applyTreeMutation(res.tree, { ruleId: rule.id, preferred: action });
                });
            });
            item.addEventListener('dragstart', (e) => {
                if (e.target?.closest?.('button')) { e.preventDefault(); return; }
                this._draggedRuleId = rule.id;
                item.classList.add('is-dragging');
                if (e.dataTransfer) { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('application/x-vcp-tavern-rule', rule.id); }
            });
            item.addEventListener('dragover', (e) => {
                if (!isInternalDrag(e)) return;
                if (this._draggedRuleId === rule.id) {
                    list.querySelectorAll('[data-drop-zone]').forEach(el => this._clearRowDropState(el));
                    return;
                }
                const zone = this._getDropZone(item, e.clientY);
                const check = moveTreeNode(this.uiState.tree, getCustomRules(), this._draggedRuleId, rule.id, zone);
                if (!check.changed) {
                    this._clearRowDropState(item);
                    if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
                    return;
                }
                e.preventDefault();
                if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
                list.querySelectorAll('[data-drop-zone]').forEach(el => { if (el !== item) this._clearRowDropState(el); });
                this._clearRowDropState(item);
                item.setAttribute('data-drop-zone', zone);
                item.classList.add(`tavern-drop-${zone}`);
            });
            item.addEventListener('dragleave', (e) => { if (!item.contains(e.relatedTarget)) this._clearRowDropState(item); });
            item.addEventListener('drop', (e) => {
                if (!isInternalDrag(e)) return;
                e.preventDefault();
                const res = moveTreeNode(this.uiState.tree, getCustomRules(), this._draggedRuleId, rule.id, this._getDropZone(item, e.clientY));
                this._clearDragIndicators(list);
                if (res.changed) this._applyTreeMutation(res.tree);
            });
            item.addEventListener('dragend', () => this._clearDragIndicators(list));
        },

        _syncManagerEnabledState(ruleId, enabled) {
            if (!this.modalEl) return;
            this._renderManagerList();
            if (this.selectedRuleId === ruleId) {
                const enabledCb = this.modalEl.querySelector('[data-role="edit"] [data-field="enabled"]');
                if (enabledCb) enabledCb.checked = Boolean(enabled);
            }
        },

        _renderManagerList() {
            if (!this.modalEl) return;
            const list = this.modalEl.querySelector('[data-role="list"]');
            this._clearDragIndicators(list);
            const current = this.uiState.view === 'official' ? 'official' : 'custom';
            const hasOfficialUpdate = (this.store.rules || []).some(r => r && r.hasOfficialUpdate === true);
            this.modalEl.querySelectorAll('.tavern-view-tab[data-view]').forEach(tab => {
                const active = tab.dataset.view === current;
                tab.classList.toggle('active', active);
                tab.setAttribute('aria-selected', active ? 'true' : 'false');
                if (tab.dataset.view === 'official') {
                    const dot = tab.querySelector('.tavern-update-dot');
                    if (hasOfficialUpdate && !dot) {
                        const el = document.createElement('span');
                        el.className = 'tavern-update-dot';
                        el.title = '有已定制的官方规则存在上游更新';
                        tab.appendChild(el);
                    } else if (!hasOfficialUpdate && dot) {
                        dot.remove();
                    }
                }
            });
            list.innerHTML = '';
            list.setAttribute('data-view', current);

            const tagClass = (r) => r.type === 'system_suffix' ? 'tag-system' : r.type === 'user_suffix' ? 'tag-user' : 'tag-context';
            const query = this.modalEl.querySelector('.tavern-rule-search')?.value?.trim().toLowerCase();
            if (current === 'official' || query) {
                const source = current === 'official' ? this._getOfficialRules() : this._getCustomRules();
                const rules = query ? source.filter(r => [r.name || '未命名规则', r.runtimeSwitch ? '请求开关' : TYPE_LABELS[r.type], r.content]
                    .some(value => typeof value === 'string' && value.toLowerCase().includes(query))) : source;
                if (query && !rules.length) {
                    list.innerHTML = '<div class="tavern-manager-list-empty">当前分组没有匹配的规则</div>';
                    this._renderHiddenOfficialBar();
                    return;
                }
                if (!rules.length) { list.innerHTML = '<div class="tavern-manager-list-empty">尚无官方规则</div>'; this._renderHiddenOfficialBar(); return; }
                for (const rule of rules) {
                    const item = document.createElement('div');
                    item.className = `tavern-manager-list-item${current === 'official' ? ' tavern-official-item' : ''}${rule.runtimeSwitch ? ' tavern-runtime-rule' : ''}${rule.id === this.selectedRuleId ? ' selected' : ''}${rule.enabled === false ? ' disabled' : ''}`;
                    item.setAttribute('data-id', rule.id);
                    item.tabIndex = 0;
                    const officialStateTag = rule.isBuiltin && rule.hasOfficialUpdate
                        ? '<span class="tavern-rule-tag tag-official-update">有新版</span>'
                        : (rule.isBuiltin && rule.isCustomized
                            ? '<span class="tavern-rule-tag tag-official-custom">已定制</span>'
                            : '');
                    item.innerHTML = `<span class="tavern-rule-tag ${tagClass(rule)}">${rule.runtimeSwitch ? '请求开关' : escapeHtml(TYPE_LABELS[rule.type] || rule.type)}</span>${officialStateTag}<span class="item-name">${escapeHtml(rule.name || '未命名规则')}</span>`;
                    const pick = () => { this.selectedRuleId = rule.id; this._renderManagerList(); this._renderManagerEditPanel(); };
                    item.addEventListener('click', pick);
                    item.addEventListener('keydown', (e) => {
                        if (!e.isComposing && e.keyCode !== 229 && (e.key === 'Enter' || e.key === ' ') && e.target === item) {
                            e.preventDefault(); pick(); this._restoreTreeFocus(rule.id, 'row');
                        }
                    });
                    list.appendChild(item);
                }
                this._renderHiddenOfficialBar();
                return;
            }
            this._renderHiddenOfficialBar();

            const customRules = this._getCustomRules();
            if (!customRules.length) { list.innerHTML = '<div class="tavern-manager-list-empty">尚无自定义规则</div>'; this._renderHiddenOfficialBar(); return; }
            const model = buildCustomTreeModel(customRules, this.uiState.tree);
            if (!model.rows.length) { list.innerHTML = '<div class="tavern-manager-list-empty">尚无自定义规则</div>'; return; }
            for (const row of model.rows) {
                const rule = row.rule;
                const item = document.createElement('div');
                item.className = `tavern-manager-list-item tavern-tree-item${rule.id === this.selectedRuleId ? ' selected' : ''}${rule.enabled === false ? ' disabled' : ''}`;
                item.setAttribute('data-id', rule.id);
                item.setAttribute('data-depth', String(row.visualDepth));
                item.tabIndex = 0;
                item.style.setProperty('--tree-depth', String(row.visualDepth));
                if (row.hasChildren) item.setAttribute('aria-expanded', row.collapsed ? 'false' : 'true');
                const toggleHtml = row.hasChildren
                    ? `<button type="button" class="tavern-tree-toggle" data-tree-action="toggle" aria-label="${row.collapsed ? '展开分组' : '折叠分组'}" title="${row.collapsed ? '展开' : '折叠'}">${row.collapsed ? SVG_RIGHT : SVG_DOWN}</button>`
                    : '<span class="tavern-tree-spacer" aria-hidden="true"></span>';
                item.innerHTML = `${toggleHtml}<span class="tavern-rule-tag ${tagClass(rule)}">${escapeHtml(TYPE_LABELS[rule.type] || rule.type)}</span><span class="item-name">${escapeHtml(rule.name || '未命名规则')}</span><span class="tavern-tree-actions"><button type="button" class="tavern-tree-action-btn" data-tree-action="outdent" ${row.canOutdent ? '' : 'disabled'} aria-label="向左提升层级" title="提升层级 (Alt+←)">${SVG_OUTDENT}</button><button type="button" class="tavern-tree-action-btn" data-tree-action="indent" ${row.canIndent ? '' : 'disabled'} aria-label="向右缩进为子项" title="缩进为子项 (Alt+→)">${SVG_INDENT}</button></span>`;
                this._bindCustomRowEvents(item, row, list);
                list.appendChild(item);
            }
        },

        _renderHiddenOfficialBar() {
            if (!this.modalEl) return;
            const bar = this.modalEl.querySelector('[data-role="hidden-official"]');
            if (!bar) return;
            const hiddenList = Array.isArray(this.store.hiddenOfficialRules) ? this.store.hiddenOfficialRules : [];
            if (this.uiState.view !== 'official' || hiddenList.length === 0) {
                bar.hidden = true;
                bar.innerHTML = '';
                return;
            }
            bar.hidden = false;
            bar.innerHTML = `
                <details class="tavern-hidden-official-details">
                    <summary class="tavern-hidden-official-summary">
                        <span>已隐藏 ${hiddenList.length} 条官方规则</span>
                        <button type="button" class="tavern-hidden-restore-all-btn" data-action="unhide-all">全部恢复</button>
                    </summary>
                    <div class="tavern-hidden-official-items">
                        ${hiddenList.map(item => `
                            <div class="tavern-hidden-official-item">
                                <span class="tavern-hidden-official-name" title="${escapeHtml(item.name || item.key || item.id)}">${escapeHtml(item.name || item.key || item.id)}</span>
                                <button type="button" class="tavern-hidden-restore-btn" data-action="unhide-one" data-key="${escapeHtml(item.key || item.builtinKey || item.id)}">恢复显示</button>
                            </div>
                        `).join('')}
                    </div>
                </details>
            `;
            const restoreKeys = async (keys, preferredId) => {
                if (!keys.length) return;
                const modal = this.modalEl;
                const result = await this._enqueueStoreWrite(async () => {
                    const nextStore = { ...this.store, unhideOfficialKeys: keys };
                    const saveRes = await this._saveStoreUnlocked(nextStore);
                    if (saveRes?.success && !saveRes.store) this.store = nextStore;
                    return saveRes;
                });
                if (result && result.success) {
                    if (this.modalEl === modal && preferredId) {
                        const restored = (this.store.rules || []).find(r => r.id === preferredId || r.builtinKey === keys[0]);
                        if (restored) this.selectedRuleId = restored.id;
                    }
                    if (this.modalEl) {
                        this._renderManagerList();
                        if (this.modalEl === modal) this._renderManagerEditPanel();
                    }
                    window.uiHelperFunctions?.showToastNotification?.('已恢复显示官方规则', 'success');
                } else {
                    window.uiHelperFunctions?.showToastNotification?.(`恢复失败: ${result?.error || '未知错误'}`, 'error');
                }
            };
            const allBtn = bar.querySelector('[data-action="unhide-all"]');
            if (allBtn) {
                allBtn.addEventListener('click', async (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const keys = hiddenList.map(item => item.key || item.builtinKey || item.id).filter(Boolean);
                    await restoreKeys(keys, null);
                });
            }
            bar.querySelectorAll('[data-action="unhide-one"]').forEach(btn => {
                btn.addEventListener('click', async () => {
                    const key = btn.getAttribute('data-key');
                    const matched = hiddenList.find(item => (item.key || item.builtinKey || item.id) === key);
                    if (key) await restoreKeys([key], matched?.id || null);
                });
            });
        },

        _renderManagerEditPanel() {
            if (!this.modalEl) return;
            const panel = this.modalEl.querySelector('[data-role="edit"]');
            const rule = (this.store.rules || []).find(r => r.id === this.selectedRuleId);
            if (!rule) {
                panel.innerHTML = `<div class="tavern-manager-edit-empty">在左侧选择或新建一条规则</div>`;
                return;
            }
            if (rule.runtimeSwitch) {
                panel.innerHTML = `
                    <div class="tavern-form-row">
                        <label>${escapeHtml(rule.name)}</label>
                        <div class="tavern-help-text">${escapeHtml(rule.description)}</div>
                    </div>
                    <div class="tavern-form-row-inline">
                        <div>
                            <label for="tavern-hosted-fc-scope">作用范围</label>
                            <select id="tavern-hosted-fc-scope" data-field="scope">
                                <option value="agent" ${rule.scope === 'agent' ? 'selected' : ''}>仅单聊</option>
                                <option value="group" ${rule.scope === 'group' ? 'selected' : ''}>仅群聊</option>
                                <option value="global" ${rule.scope === 'global' ? 'selected' : ''}>全局（单聊＋群聊）</option>
                            </select>
                        </div>
                        <div class="tavern-form-toggle-cell">
                            <label for="tavern-hosted-fc-enabled">默认启用</label>
                            <label class="tavern-switch tavern-switch-large">
                                <input id="tavern-hosted-fc-enabled" data-field="enabled" type="checkbox" ${rule.enabled ? 'checked' : ''}>
                                <span class="tavern-slider"></span>
                            </label>
                        </div>
                    </div>
                    <div class="tavern-form-row tavern-form-row--content">
                        <div class="tavern-form-row-header">
                            <label for="tavern-hosted-fc-description">工具描述（function.description）</label>
                            <button type="button" class="tavern-content-zoom-btn" data-action="zoom-content">放大编辑</button>
                        </div>
                        <textarea id="tavern-hosted-fc-description" data-field="description" maxlength="4000">${escapeHtml(rule.functionDescription)}</textarea>
                        <div class="tavern-help-text">仅随 vcptools 工具声明发送，不追加到系统提示词；留空恢复内置描述。</div>
                    </div>
                    <div class="tavern-edit-actions"><button type="button" class="save-button" data-action="save">保存</button></div>`;
                const description = panel.querySelector('[data-field="description"]');
                window.VCPTextZoom?.attach(description, { button: panel.querySelector('[data-action="zoom-content"]'), title: '工具描述', floating: true });
                const save = panel.querySelector('[data-action="save"]');
                save.addEventListener('click', async () => {
                    const modal = this.modalEl;
                    const payload = {
                        enabled: panel.querySelector('[data-field="enabled"]').checked,
                        scope: panel.querySelector('[data-field="scope"]').value,
                        description: description.value,
                    };
                    save.disabled = true;
                    try {
                        await this._enqueueStoreWrite(async () => {
                            const result = await getApi().tavernSaveHostedNativeFc(payload);
                            if (!result?.success) throw new Error(result?.error || '保存失败');
                            if (result.store) this.store = result.store;
                            if (this.modalEl) this._renderManagerList();
                            if (this.modalEl === modal && save.isConnected) this._renderManagerEditPanel();
                        });
                        window.uiHelperFunctions?.showToastNotification?.('原生 FC 设置已保存', 'success');
                    } catch (error) {
                        window.uiHelperFunctions?.showToastNotification?.(error.message, 'error');
                    } finally {
                        save.disabled = false;
                    }
                });
                return;
            }
            const isContext = rule.type === 'context_inject';
            const wrapEnabled = rule.wrap !== false;
            panel.innerHTML = `
                ${rule.hasOfficialUpdate && rule.officialDefault ? `
                <div class="tavern-official-update-banner">
                    <div class="tavern-official-update-banner-text">官方预设已发布新版内容，您当前使用的是本地定制版本。</div>
                    <details class="tavern-official-diff-preview">
                        <summary>查看官方最新内容</summary>
                        <pre>${escapeHtml(rule.officialDefault.content || '')}</pre>
                    </details>
                    <div class="tavern-official-update-actions">
                        <button type="button" class="save-button" data-action="adopt-official">同步官方新版</button>
                        <button type="button" class="secondary-button" data-action="keep-custom">保留当前定制</button>
                    </div>
                </div>
                ` : ''}
                ${rule.isBuiltin ? `
                <div class="tavern-help-text" style="margin-bottom:12px;">
                    此规则来源于官方预设（只读基座）。您的排序、启停与内容定制均保存在本地个人配置中，官方规则文件保持纯净不变。
                </div>
                ` : ''}
                <div class="tavern-form-row">
                    <label>规则名称</label>
                    <input type="text" data-field="name" value="${escapeHtml(rule.name || '')}">
                </div>
                <div class="tavern-form-row-inline">
                    <div>
                        <label>规则类型</label>
                        <select data-field="type">
                            <option value="system_suffix" ${rule.type === 'system_suffix' ? 'selected' : ''}>系统提示词尾部</option>
                            <option value="user_suffix" ${rule.type === 'user_suffix' ? 'selected' : ''}>用户消息尾部</option>
                            <option value="context_inject" ${rule.type === 'context_inject' ? 'selected' : ''}>上下文注入</option>
                        </select>
                    </div>
                    <div>
                        <label>作用范围</label>
                        <select data-field="scope">
                            <option value="global" ${rule.scope === 'global' ? 'selected' : ''}>全局（单聊+群聊）</option>
                            <option value="agent"  ${rule.scope === 'agent' ? 'selected' : ''}>仅单聊</option>
                            <option value="group"  ${rule.scope === 'group' ? 'selected' : ''}>仅群聊</option>
                        </select>
                    </div>
                    <div class="tavern-form-toggle-cell">
                        <label>启用</label>
                        <label class="tavern-switch tavern-switch-large">
                            <input type="checkbox" data-field="enabled" ${rule.enabled !== false ? 'checked' : ''}>
                            <span class="tavern-slider"></span>
                        </label>
                    </div>
                </div>
                ${isContext ? `
                <div class="tavern-form-row-inline">
                    <div>
                        <label>注入角色</label>
                        <select data-field="role">
                            <option value="user"      ${rule.role === 'user' ? 'selected' : ''}>用户 (user)</option>
                            <option value="assistant" ${rule.role === 'assistant' ? 'selected' : ''}>AI (assistant)</option>
                        </select>
                    </div>
                    <div>
                        <label>深度</label>
                        <input type="number" data-field="depth" min="0" step="1" value="${Number(rule.depth) || 0}">
                        <div class="tavern-help-text">0 = 插入在最后一条消息之后；N = 倒数第 N+1 条之前</div>
                    </div>
                </div>
                ` : ''}
                <div class="tavern-form-row tavern-form-toggle-row">
                    <div class="tavern-form-toggle-line">
                        <div class="tavern-form-toggle-info">
                            <div class="tavern-form-toggle-title">使用 VCPChat 包裹标记</div>
                            <div class="tavern-help-text">关闭后将进行裸注入，不再添加 [本信息由VCPChat客户端注入] / [临时注入结束] 包裹</div>
                        </div>
                        <label class="tavern-switch tavern-switch-large">
                            <input type="checkbox" data-field="wrap" ${wrapEnabled ? 'checked' : ''}>
                            <span class="tavern-slider"></span>
                        </label>
                    </div>
                </div>
                <div class="tavern-form-row tavern-form-row--content">
                    <div class="tavern-form-row-header">
                        <label>注入内容</label>
                        <button type="button" class="tavern-content-zoom-btn" data-action="zoom-content" title="放大编辑注入内容 (可双击输入框)">
                            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <polyline points="15 3 21 3 21 9"></polyline>
                                <polyline points="9 21 3 21 3 15"></polyline>
                                <line x1="21" y1="3" x2="14" y2="10"></line>
                                <line x1="3" y1="21" x2="10" y2="14"></line>
                            </svg>
                            <span>放大编辑</span>
                        </button>
                    </div>
                    <textarea data-field="content" placeholder="${wrapEnabled ? '将以 [本信息由VCPChat客户端注入] ... [临时注入结束] 包裹后注入' : '裸注入：将原样发送给模型'}">${escapeHtml(rule.content || '')}</textarea>
                </div>
                <div class="tavern-edit-actions">
                    <button type="button" class="save-button" data-action="save">保存</button>
                    <button type="button" class="secondary-button" data-action="cancel">取消</button>
                    ${rule.isBuiltin && rule.isCustomized ? '<button type="button" class="secondary-button" data-action="reset-official">恢复默认</button>' : ''}
                    <button type="button" class="danger-button" data-action="delete">${rule.isBuiltin ? '隐藏规则' : '删除'}</button>
                </div>
            `;

            const applyOfficialAction = async (ruleId, mutate, successMsg, failPrefix) => {
                const modal = this.modalEl;
                const result = await this._enqueueStoreWrite(async () => {
                    const prevRules = Array.isArray(this.store.rules) ? this.store.rules : [];
                    const idx = prevRules.findIndex(r => r && r.id === ruleId);
                    if (idx === -1) return null;
                    const nextRule = { ...prevRules[idx] };
                    mutate(nextRule);
                    const nextStore = { ...this.store, rules: prevRules.map((r, i) => (i === idx ? nextRule : r)) };
                    const saveRes = await this._saveStoreUnlocked(nextStore);
                    if (saveRes?.success && !saveRes.store) this.store = nextStore;
                    return saveRes;
                });
                if (!result) return;
                if (result.success) {
                    if (this.modalEl) {
                        this._renderManagerList();
                        if (this.modalEl === modal && this.selectedRuleId === ruleId) this._renderManagerEditPanel();
                    }
                    window.uiHelperFunctions?.showToastNotification?.(successMsg, 'success');
                } else {
                    window.uiHelperFunctions?.showToastNotification?.(`${failPrefix}: ${result?.error || '未知错误'}`, 'error');
                }
            };
            const adoptBtn = panel.querySelector('[data-action="adopt-official"]');
            if (adoptBtn) {
                adoptBtn.addEventListener('click', () => applyOfficialAction(
                    rule.id,
                    (r) => { r._resetOfficialPatch = true; delete r._patchOfficial; delete r._ackOfficialUpdate; },
                    '已同步官方新版（保留当前排序与启停）',
                    '同步失败'
                ));
            }
            const keepCustomBtn = panel.querySelector('[data-action="keep-custom"]');
            if (keepCustomBtn) {
                keepCustomBtn.addEventListener('click', () => applyOfficialAction(
                    rule.id,
                    (r) => { r._ackOfficialUpdate = true; delete r._resetOfficialPatch; },
                    '已确认保留当前定制',
                    '操作失败'
                ));
            }
            const resetOfficialBtn = panel.querySelector('[data-action="reset-official"]');
            if (resetOfficialBtn) {
                resetOfficialBtn.addEventListener('click', () => applyOfficialAction(
                    rule.id,
                    (r) => { r._resetOfficialPatch = true; delete r._patchOfficial; delete r._ackOfficialUpdate; },
                    '已恢复官方默认定义（保留当前排序与启停）',
                    '恢复失败'
                ));
            }
            panel.querySelector('[data-action="save"]').addEventListener('click', async () => {
                await this._saveCurrentEdit();
            });
            panel.querySelector('[data-action="cancel"]').addEventListener('click', () => {
                this._renderManagerEditPanel();
            });
            panel.querySelector('[data-action="delete"]').addEventListener('click', async () => {
                await this._deleteCurrentRule();
            });

            const contentTextarea = panel.querySelector('textarea[data-field="content"]');
            const zoomBtn = panel.querySelector('[data-action="zoom-content"]');
            if (contentTextarea && window.VCPTextZoom) {
                window.VCPTextZoom.attach(contentTextarea, {
                    button: zoomBtn,
                    title: '注入内容',
                    badge: () => {
                        const nameInput = panel.querySelector('input[data-field="name"]');
                        return nameInput ? nameInput.value : (rule.name || '');
                    },
                    placeholder: '在此编辑注入内容...',
                    floating: true
                });
            } else if (zoomBtn && contentTextarea) {
                const triggerZoom = () => {
                    const nameInput = panel.querySelector('input[data-field="name"]');
                    const ruleName = nameInput ? nameInput.value : (rule.name || '');
                    this.openContentZoomModal(contentTextarea, ruleName);
                };
                zoomBtn.addEventListener('click', triggerZoom);
                contentTextarea.addEventListener('dblclick', triggerZoom);
            }
        },

        openContentZoomModal(textarea, ruleName = '') {
            if (!textarea || !window.VCPTextZoom) return null;
            return window.VCPTextZoom.open(textarea, {
                title: '注入内容',
                badge: ruleName,
                placeholder: '在此编辑注入内容...',
                floating: true
            });
        },

        _addNewRule(type) {
            const engine = window.TavernRulesEngine;
            const newRule = engine
                ? engine.createDefaultRule(type)
                : {
                    id: 'rule_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
                    name: '新规则',
                    type: type || 'system_suffix',
                    content: '',
                    scope: 'global',
                    ...(type === 'context_inject' ? { role: 'user', depth: 0 } : {})
                };
            newRule.enabled = false;
            newRule.wrap = false;
            newRule.source = 'user';
            newRule.isBuiltin = false;
            const modal = this.modalEl;
            return this._enqueueStoreWrite(async () => {
                const prevRules = Array.isArray(this.store.rules) ? this.store.rules : [];
                const prevCustomIds = prevRules.filter(r => r && !isOfficialRule(r)).map(r => r.id);
                const nextStore = { ...this.store, rules: [...prevRules, newRule] };
                const result = await this._saveStoreUnlocked(nextStore);
                if (!result?.success) return result;
                if (!result.store) this.store = nextStore;
                this.uiState.tree = appendNewRuleToTree(this.uiState.tree, prevCustomIds, newRule.id);
                if (this.modalEl === modal) {
                    this.uiState.view = 'custom';
                    this.selectedRuleId = newRule.id;
                    saveUiState(this.uiState);
                    this._renderManagerList();
                    this._renderManagerEditPanel();
                } else {
                    saveUiState(this.uiState);
                    if (this.modalEl) this._renderManagerList();
                }
                return result;
            }).then((result) => {
                if (!result?.success) {
                    window.uiHelperFunctions?.showToastNotification?.(`保存失败: ${result?.error || '未知错误'}`, 'error');
                }
                return result;
            }).catch((error) => {
                console.error('[TavernManager] add rule failed:', error);
            });
        },

        async _saveCurrentEdit() {
            const modal = this.modalEl;
            if (!modal) return;
            const ruleId = this.selectedRuleId;
            if (!ruleId) return;
            const panel = modal.querySelector('[data-role="edit"]');
            const get = (field) => panel.querySelector(`[data-field="${field}"]`);
            const typeEl = get('type');
            if (!typeEl) return;
            const wrapEl = get('wrap');
            const roleEl = get('role');
            const depthEl = get('depth');
            const patch = {
                name: (get('name').value || '').trim() || '未命名规则',
                type: typeEl.value,
                scope: get('scope').value || 'global',
                enabled: !!get('enabled').checked,
                wrap: wrapEl ? !!wrapEl.checked : true,
                content: get('content').value || '',
                role: roleEl ? (roleEl.value === 'assistant' ? 'assistant' : 'user') : null,
                depth: depthEl ? Math.max(0, parseInt(depthEl.value, 10) || 0) : null,
            };

            const result = await this._enqueueStoreWrite(async () => {
                const prevRules = Array.isArray(this.store.rules) ? this.store.rules : [];
                const idx = prevRules.findIndex(r => r && r.id === ruleId);
                if (idx === -1) return null;
                const prevRule = prevRules[idx];
                const nextRule = {
                    ...prevRule,
                    name: patch.name,
                    type: patch.type,
                    scope: patch.scope,
                    enabled: patch.enabled,
                    wrap: patch.wrap,
                    content: patch.content,
                };
                if (patch.type === 'context_inject') {
                    nextRule.role = patch.role !== null ? patch.role : (prevRule.type === 'context_inject' ? prevRule.role : 'user');
                    nextRule.depth = patch.depth !== null ? patch.depth : (prevRule.type === 'context_inject' ? prevRule.depth : 0);
                } else if (prevRule.type === 'context_inject') {
                    delete nextRule.role;
                    delete nextRule.depth;
                }
                if (nextRule.isBuiltin) {
                    const def = nextRule.officialDefault;
                    if (def) {
                        const sameCore =
                            nextRule.name === def.name &&
                            nextRule.type === def.type &&
                            (nextRule.scope || 'global') === (def.scope || 'global') &&
                            (nextRule.wrap !== false) === (def.wrap !== false) &&
                            (nextRule.content || '') === (def.content || '');
                        const sameContext = nextRule.type !== 'context_inject' || (
                            (nextRule.role === 'assistant' ? 'assistant' : 'user') === (def.role === 'assistant' ? 'assistant' : 'user') &&
                            Math.max(0, parseInt(nextRule.depth, 10) || 0) === Math.max(0, parseInt(def.depth, 10) || 0)
                        );
                        if (sameCore && sameContext) {
                            nextRule._resetOfficialPatch = true;
                            delete nextRule._patchOfficial;
                        } else {
                            nextRule._patchOfficial = true;
                            delete nextRule._resetOfficialPatch;
                        }
                    } else {
                        nextRule._patchOfficial = true;
                        delete nextRule._resetOfficialPatch;
                    }
                }

                const nextStore = { ...this.store, rules: prevRules.map((r, i) => (i === idx ? nextRule : r)) };
                const saveRes = await this._saveStoreUnlocked(nextStore);
                if (!saveRes?.success) return saveRes;
                if (!saveRes.store) this.store = nextStore;
                if (this.modalEl) {
                    this._renderManagerList();
                    if (this.modalEl === modal && this.selectedRuleId === ruleId) this._renderManagerEditPanel();
                }
                return saveRes;
            });
            if (!result) return;
            if (result.success) {
                window.uiHelperFunctions?.showToastNotification?.('规则已保存', 'success');
            } else {
                window.uiHelperFunctions?.showToastNotification?.(`保存失败: ${result?.error || '未知错误'}`, 'error');
            }
            return result;
        },

        async _deleteCurrentRule() {
            const modal = this.modalEl;
            const rule = (this.store.rules || []).find(r => r.id === this.selectedRuleId);
            if (!rule) return;

            const confirmFn = (window.uiHelperFunctions && typeof window.uiHelperFunctions.showConfirmDialog === 'function')
                ? window.uiHelperFunctions.showConfirmDialog.bind(window.uiHelperFunctions)
                : null;
            let confirmed;
            if (confirmFn) {
                if (rule.isBuiltin) {
                    confirmed = await confirmFn(
                        `确定要隐藏官方规则 "${rule.name}" 吗？隐藏后不会影响官方文件，随时可在列表底部恢复显示。`,
                        '隐藏官方规则',
                        '隐藏',
                        '取消',
                        true
                    );
                } else {
                    confirmed = await confirmFn(
                        `确定要删除用户规则 "${rule.name}" 吗？删除后不会自动恢复。`,
                        '删除规则',
                        '删除',
                        '取消',
                        true
                    );
                }
            } else {
                confirmed = window.confirm(
                    rule.isBuiltin
                        ? `确定要隐藏官方规则 "${rule.name}" 吗？隐藏后不会影响官方文件，随时可在列表底部恢复显示。`
                        : `确定要删除用户规则 "${rule.name}" 吗？删除后不会自动恢复。`
                );
            }
            if (!confirmed || this.modalEl !== modal) return;

            const result = await this._enqueueStoreWrite(async () => {
                const prevRules = Array.isArray(this.store.rules) ? this.store.rules : [];
                const target = prevRules.find(r => r && r.id === rule.id);
                if (!target) return null;
                const beforeViewIds = this._getViewRuleIds(this.uiState.view);
                const removedIndex = beforeViewIds.indexOf(target.id);
                const isOfficial = isOfficialRule(target);
                const nextStore = { ...this.store, rules: prevRules.filter(r => r.id !== target.id) };
                if (isOfficial) {
                    nextStore.hideOfficialKeys = [target.builtinKey || target.id];
                }
                const saveRes = await this._saveStoreUnlocked(nextStore);
                if (!saveRes?.success) return saveRes;
                if (!saveRes.store) this.store = nextStore;
                if (!isOfficial) {
                    this.uiState.tree = removeNodePromoteChildren(this.uiState.tree, target.id);
                    saveUiState(this.uiState);
                }
                if (this.modalEl) {
                    const reselected = this.selectedRuleId === target.id;
                    if (reselected) {
                        const afterViewIds = this._getViewRuleIds(this.uiState.view);
                        this.selectedRuleId = afterViewIds.length === 0
                            ? null
                            : afterViewIds[Math.min(Math.max(removedIndex, 0), afterViewIds.length - 1)];
                    }
                    this._renderManagerList();
                    if (reselected) this._renderManagerEditPanel();
                }
                return saveRes;
            });
            if (!result) return;
            if (!result.success) {
                window.uiHelperFunctions?.showToastNotification?.(`删除失败: ${result?.error || '未知错误'}`, 'error');
            }
            return result;
        },

        // ====================== 给主聊天流程使用的注入辅助 ======================
        /**
         * 渲染端用：返回符合作用域的活跃规则
         */
        getActiveRulesForScope(scope) {
            return (this.store.rules || []).filter(r => {
                if (!r || r.enabled === false) return false;
                const ruleScope = r.scope || 'global';
                return ruleScope === 'global' || ruleScope === scope;
            });
        }
    };

    window.TavernManager = TavernManager;

    // 自动初始化
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
            TavernManager.init().catch(err => console.error('[TavernManager] init error:', err));
        });
    } else {
        TavernManager.init().catch(err => console.error('[TavernManager] init error:', err));
    }
})();
