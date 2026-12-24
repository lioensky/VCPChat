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
        _storeWriteChain: Promise.resolve(),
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
        async openManagerModal() {
            this.overrideOwner = null;
            await this.loadStore();
            this.selectedRuleId = (this.store.rules && this.store.rules[0]) ? this.store.rules[0].id : null;
            this._buildManagerModal();
        },

        _buildManagerModal() {
            // 回收旧实例与监听，避免重复打开残留悬浮窗事件
            this.closeManagerModal({ emitVisibilityEvent: false });
            const existing = document.getElementById('tavernManagerModal');
            if (existing) existing.remove();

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
                            <div class="tavern-manager-list-toolbar">
                                <select data-role="new-type">
                                    <option value="system_suffix">系统提示词注入</option>
                                    <option value="user_suffix">用户消息注入</option>
                                    <option value="context_inject">上下文注入</option>
                                </select>
                                <button type="button" data-action="add">新建</button>
                            </div>
                            <div class="tavern-manager-list" data-role="list"></div>
                            <div class="tavern-hidden-official-bar" data-role="hidden-official" hidden></div>
                        </div>
                        <div class="tavern-manager-edit-panel" data-role="edit"></div>
                    </div>
                </div>
            `;
            document.body.appendChild(modal);
            this.modalEl = modal;

            modal.querySelector('[data-action="close"]').addEventListener('click', () => this.closeManagerModal());
            modal.querySelector('[data-action="add"]').addEventListener('click', () => {
                const select = modal.querySelector('[data-role="new-type"]');
                this._addNewRule(select.value);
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

            document.dispatchEvent(new CustomEvent('modal-visibility-changed', {
                detail: { modalId: 'tavernManagerModal', active: true, root: modal },
            }));

            this._renderManagerList();
            this._renderManagerEditPanel();
        },

        closeManagerModal({ emitVisibilityEvent = true } = {}) {
            if (this._modalVisibilityHandler) {
                document.removeEventListener('modal-visibility-changed', this._modalVisibilityHandler);
                this._modalVisibilityHandler = null;
            }
            window.VCPTextZoom?.closeAll?.();
            if (this.sortableInstance) {
                this.sortableInstance.destroy();
                this.sortableInstance = null;
            }
            if (this.floatingHandle) {
                this.floatingHandle.destroy?.();
                this.floatingHandle = null;
            }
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
            
            // 销毁旧的 Sortable 实例以防内存泄漏和事件重复绑定
            if (this.sortableInstance) {
                this.sortableInstance.destroy();
                this.sortableInstance = null;
            }

            const rules = this.store.rules || [];
            list.innerHTML = '';
            if (rules.length === 0) {
                list.innerHTML = `<div style="padding:14px;color:var(--secondary-text);text-align:center;font-size:12px;">尚无规则</div>`;
            } else {
                rules.forEach(rule => {
                    const item = document.createElement('div');
                    item.className = 'tavern-manager-list-item';
                    if (rule.runtimeSwitch) item.classList.add('tavern-runtime-rule');
                    item.setAttribute('data-id', rule.id);
                    if (rule.id === this.selectedRuleId) item.classList.add('selected');
                    if (rule.enabled === false) item.classList.add('disabled');
                    const typeTagClass = rule.type === 'system_suffix' ? 'tag-system'
                                        : rule.type === 'user_suffix' ? 'tag-user' : 'tag-context';
                    const officialStateTag = rule.isBuiltin && rule.hasOfficialUpdate
                        ? '<span class="tavern-rule-tag tag-official-update" style="flex-shrink:0;">有新版</span>'
                        : (rule.isBuiltin && rule.isCustomized
                            ? '<span class="tavern-rule-tag tag-official-custom" style="flex-shrink:0;">已定制</span>'
                            : '');
                    item.innerHTML = `
                        <span class="tavern-rule-tag ${typeTagClass}" style="flex-shrink:0;">${rule.runtimeSwitch ? '请求开关' : escapeHtml(TYPE_LABELS[rule.type] || rule.type)}</span>
                        ${rule.isBuiltin ? '<span class="tavern-rule-tag" style="flex-shrink:0;">官方</span>' : ''}
                        ${officialStateTag}
                        <span class="item-name">${escapeHtml(rule.name || '未命名规则')}</span>
                        ${rule.runtimeSwitch ? '' : `<div class="tavern-drag-handle" title="长按整行或拖拽手柄排序">
                            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <circle cx="9" cy="12" r="1"></circle>
                                <circle cx="9" cy="5" r="1"></circle>
                                <circle cx="9" cy="19" r="1"></circle>
                                <circle cx="15" cy="12" r="1"></circle>
                                <circle cx="15" cy="5" r="1"></circle>
                                <circle cx="15" cy="19" r="1"></circle>
                            </svg>
                        </div>`}
                    `;
                    item.addEventListener('click', (e) => {
                        // 如果点击的是拖拽手柄，不触发选中
                        if (e.target.closest('.tavern-drag-handle')) return;
                        this.selectedRuleId = rule.id;
                        this._renderManagerList();
                        this._renderManagerEditPanel();
                    });
                    list.appendChild(item);
                });

                // 初始化 Sortable
                if (window.Sortable) {
                    this.sortableInstance = window.Sortable.create(list, {
                        draggable: '.tavern-manager-list-item:not(.tavern-runtime-rule)',
                        delay: 300, // 长按 300ms 触发拖拽
                        delayOnTouchOnly: false, // 桌面端也支持长按
                        touchStartThreshold: 5,
                        animation: 150,
                        ghostClass: 'tavern-sortable-ghost',
                        chosenClass: 'tavern-sortable-chosen',
                        dragClass: 'tavern-sortable-drag',
                        fallbackTolerance: 3,
                        onEnd: async () => {
                            const items = list.querySelectorAll('.tavern-manager-list-item');
                            const newOrderIds = Array.from(items).map(el => el.getAttribute('data-id'));

                            const ruleMap = new Map(this.store.rules.map(r => [r.id, r]));
                            const sortedRules = [];
                            newOrderIds.forEach(id => {
                                if (ruleMap.has(id)) {
                                    sortedRules.push(ruleMap.get(id));
                                }
                            });

                            this.store.rules.forEach(r => {
                                if (!newOrderIds.includes(r.id)) {
                                    sortedRules.push(r);
                                }
                            });

                            const result = await this._enqueueStoreWrite(async () => {
                                const nextStore = { ...this.store, rules: sortedRules };
                                const saveRes = await this._saveStoreUnlocked(nextStore);
                                if (saveRes?.success && !saveRes.store) this.store = nextStore;
                                return saveRes;
                            });
                            if (result && result.success) {
                                window.uiHelperFunctions?.showToastNotification?.('顺序已更新并保存', 'success');
                            } else {
                                window.uiHelperFunctions?.showToastNotification?.(`保存顺序失败: ${result?.error || '未知错误'}`, 'error');
                            }
                            this._renderManagerList();
                        }
                    });
                } else {
                    console.warn('[TavernManager] Sortable.js is not loaded.');
                }
            }

            this._renderHiddenOfficialBar();
        },

        _renderHiddenOfficialBar() {
            if (!this.modalEl) return;
            const bar = this.modalEl.querySelector('[data-role="hidden-official"]');
            if (!bar) return;
            const hiddenList = Array.isArray(this.store.hiddenOfficialRules) ? this.store.hiddenOfficialRules : [];
            if (hiddenList.length === 0) {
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
                const nextStore = { ...this.store, rules: [...prevRules, newRule] };
                const result = await this._saveStoreUnlocked(nextStore);
                if (!result?.success) return result;
                if (!result.store) this.store = nextStore;
                if (this.modalEl === modal) {
                    this.selectedRuleId = newRule.id;
                    this._renderManagerList();
                    this._renderManagerEditPanel();
                } else if (this.modalEl) {
                    this._renderManagerList();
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
                const nextStore = { ...this.store, rules: prevRules.filter(r => r.id !== target.id) };
                if (target.isBuiltin) {
                    nextStore.hideOfficialKeys = [target.builtinKey || target.id];
                }
                const saveRes = await this._saveStoreUnlocked(nextStore);
                if (!saveRes?.success) return saveRes;
                if (!saveRes.store) this.store = nextStore;
                if (this.modalEl) {
                    const reselected = this.selectedRuleId === target.id;
                    if (reselected) {
                        this.selectedRuleId = (this.store.rules[0] && this.store.rules[0].id) || null;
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
