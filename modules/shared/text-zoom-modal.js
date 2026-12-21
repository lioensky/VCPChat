// modules/shared/text-zoom-modal.js
// VCP 通用长文本放大编辑组件 (VCPTextZoom)
// 零外部依赖，支持主窗口 (main.html) 与各独立/内嵌子应用窗口共享复用。
// 核心能力：
//   1. 双向实时响应式同步（自动派发冒泡 input 事件，关闭时若有变更补发 change 事件）
//   2. 三重视觉密度触发器（header 标题右侧微胶囊 / corner 右上角悬停渐隐角标 / icon-only 极简图标）
//   3. 无损选词手势防冲突（保留普通双击选词，Alt+双击、空框双击或 Ctrl+Shift+E 直达放大）
//   4. 跨层竞态防护（捕获级 Escape 隔离、IME 输入法 229 防误触、源节点 DOM 摘除自动级联销毁）

(function installVCPTextZoom(root, factory) {
    'use strict';
    const api = factory(root);
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.VCPTextZoom = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function createVCPTextZoom(globalRoot) {
    'use strict';

    const MODAL_ID = 'vcp-text-zoom-modal';
    const TITLE_ID = 'vcp-text-zoom-title';
    const ATTACHED_MAP = typeof WeakMap !== 'undefined' ? new WeakMap() : new Map();

    const EXPAND_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>';

    function escapeHtml(value) {
        if (value == null) return '';
        return String(value).replace(/[&<>"']/g, (ch) => ({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;'
        })[ch]);
    }

    function detectLightTheme(doc) {
        if (!doc) return false;
        const body = doc.body;
        const html = doc.documentElement;
        return Boolean(
            body?.classList?.contains('light-theme')
            || html?.classList?.contains('light-theme')
            || body?.getAttribute?.('data-vcp-theme') === 'light'
            || html?.getAttribute?.('data-vcp-theme') === 'light'
        );
    }

    function calcStats(val) {
        const str = String(val || '');
        const chars = str.length;
        const lines = str ? str.split('\n').length : 0;
        return `${lines} 行 · ${chars} 字符`;
    }

    function extractCleanLabelText(labelEl, excludeNode) {
        if (!labelEl) return '';
        const clone = labelEl.cloneNode(true);
        clone.querySelectorAll?.('button, textarea, input, select, small, .vcp-text-zoom-trigger, .vcp-settings-info-badge').forEach((n) => n.remove());
        if (excludeNode && clone.contains?.(excludeNode)) {
            excludeNode.remove();
        }
        return (clone.textContent || '').replace(/\s+/g, ' ').replace(/[:：*]+$/, '').trim();
    }

    function resolveFieldTitle(textarea, options = {}) {
        if (typeof options.title === 'function') {
            const dynamic = options.title(textarea);
            if (dynamic) return String(dynamic).trim();
        } else if (typeof options.title === 'string' && options.title.trim()) {
            return options.title.trim();
        }

        const doc = textarea?.ownerDocument;
        if (textarea?.id && doc) {
            try {
                const escapedId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(textarea.id) : textarea.id;
                const explicitLabel = doc.querySelector(`label[for="${escapedId}"]`);
                if (explicitLabel) {
                    const clean = extractCleanLabelText(explicitLabel);
                    if (clean) return clean;
                }
            } catch { /* ignore selector errors */ }
        }

        const wrappingLabel = textarea?.closest?.('label');
        if (wrappingLabel) {
            const clean = extractCleanLabelText(wrappingLabel, textarea);
            if (clean) return clean;
        }

        const group = textarea?.closest?.('.form-group, .field, .tavern-form-row, .dialog-field, .zc-field, .quick-edit-field, .setting-row');
        if (group) {
            const labelEl = group.querySelector('label, .setting-label, .zc-field-label, h4');
            if (labelEl) {
                const clean = extractCleanLabelText(labelEl, textarea);
                if (clean) return clean;
            }
        }

        const ariaLabel = textarea?.getAttribute?.('aria-label');
        if (ariaLabel && ariaLabel.trim()) return ariaLabel.trim();

        return '文本内容';
    }

    function resolveBadge(textarea, options = {}) {
        if (typeof options.badge === 'function') {
            return String(options.badge(textarea) || '').trim();
        }
        if (typeof options.badge === 'string') {
            return options.badge.trim();
        }
        return '';
    }

    function validateJsonStatus(text) {
        const trimmed = String(text || '').trim();
        if (!trimmed) return { valid: true, empty: true, text: 'JSON: 空' };
        try {
            JSON.parse(trimmed);
            return { valid: true, empty: false, text: 'JSON 语法有效' };
        } catch (err) {
            return { valid: false, empty: false, text: 'JSON 语法有误', detail: err?.message || '' };
        }
    }

    function insertTabIndentation(editor, shiftKey) {
        const value = editor.value;
        const start = editor.selectionStart ?? 0;
        const end = editor.selectionEnd ?? 0;
        const indent = '    ';
        const Evt = editor.ownerDocument.defaultView?.Event || Event;

        if (start === end && !shiftKey) {
            editor.value = value.slice(0, start) + indent + value.slice(end);
            editor.selectionStart = editor.selectionEnd = start + indent.length;
            editor.dispatchEvent(new Evt('input', { bubbles: true }));
            return;
        }

        const lineStart = value.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
        const selectedSlice = value.slice(lineStart, end);
        const lines = selectedSlice.split('\n');
        let deltaFirst = 0;
        let deltaTotal = 0;

        const updatedLines = lines.map((line, idx) => {
            if (!shiftKey) {
                if (idx === 0) deltaFirst = indent.length;
                deltaTotal += indent.length;
                return indent + line;
            }
            const match = line.match(/^(?:\t| {1,4})/);
            const removed = match ? match[0].length : 0;
            if (idx === 0) deltaFirst = -removed;
            deltaTotal -= removed;
            return removed ? line.slice(removed) : line;
        });

        editor.value = value.slice(0, lineStart) + updatedLines.join('\n') + value.slice(end);
        editor.selectionStart = Math.max(lineStart, start + deltaFirst);
        editor.selectionEnd = Math.max(editor.selectionStart, end + deltaTotal);
        editor.dispatchEvent(new Evt('input', { bubbles: true }));
    }

    /**
     * 打开放大编辑模态窗
     * @param {HTMLTextAreaElement} textarea 目标原生 textarea
     * @param {Object} options 配置项
     */
    function open(textarea, options = {}) {
        if (!textarea || textarea.disabled) return null;
        const doc = textarea.ownerDocument || globalRoot?.document;
        const win = doc?.defaultView || globalRoot;
        if (!doc || !win) return null;

        closeAll(doc, { restoreFocus: false });

        const isLight = detectLightTheme(doc);
        const isFloating = Boolean(options.floating && typeof win.VCPFloatingWindow?.attach === 'function');
        const mode = options.mode || textarea.dataset?.vcpZoomMode || 'prose';
        const isCodeLike = mode === 'code' || mode === 'json';
        const initialWrap = typeof options.wrap === 'boolean' ? options.wrap : true;
        const isReadOnly = Boolean(textarea.readOnly || options.readOnly);

        const titleText = resolveFieldTitle(textarea, options);
        const badgeText = resolveBadge(textarea, options);
        const rawVal = textarea.value || '';
        const initialSnapshot = rawVal;
        const initialStart = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : rawVal.length;
        const initialEnd = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : rawVal.length;
        const placeholder = options.placeholder ?? textarea.placeholder ?? '在此输入内容...';

        const modal = doc.createElement('div');
        modal.id = options.modalId || MODAL_ID;
        modal.className = `modal vcp-text-zoom-modal active${isFloating ? ' modal-floating-nonmodal vcp-ui-scope' : ''}${isLight ? ' light-theme' : ''}`;
        if (!isFloating && doc.querySelector('.vcp-ui-scope')) {
            modal.classList.add('vcp-ui-scope');
        }
        if (isLight) {
            modal.dataset.vcpTheme = 'light';
        }
        modal.dataset.zoomMode = mode;

        const titleId = options.titleId || TITLE_ID;
        const displayTitle = titleText.includes('放大编辑') || titleText.includes('放大查看')
            ? titleText
            : `${titleText} · ${isReadOnly ? '放大查看' : '放大编辑'}`;

        modal.innerHTML = `
            <div class="modal-content vcp-text-zoom-dialog" role="dialog" aria-modal="${isFloating ? 'false' : 'true'}" aria-labelledby="${escapeHtml(titleId)}">
                <div class="vcp-text-zoom-header">
                    <div class="vcp-text-zoom-title-group">
                        <span class="vcp-text-zoom-title" id="${escapeHtml(titleId)}">${escapeHtml(displayTitle)}</span>
                        ${badgeText ? `<span class="vcp-text-zoom-badge" title="${escapeHtml(badgeText)}">${escapeHtml(badgeText)}</span>` : ''}
                        <span class="vcp-text-zoom-stats">${calcStats(rawVal)}</span>
                        ${mode === 'json' ? '<span class="vcp-text-zoom-status" hidden></span>' : ''}
                    </div>
                    <div class="vcp-text-zoom-actions">
                        ${mode === 'json' && !isReadOnly ? '<button type="button" class="vcp-text-zoom-tool-btn vcp-zoom-format-btn" data-vcp-system-control="true" title="格式化 JSON 缩进">格式化 JSON</button>' : ''}
                        <button type="button" class="vcp-text-zoom-tool-btn vcp-zoom-wrap-btn${initialWrap ? ' active' : ''}" data-vcp-system-control="true" title="切换自动换行">自动换行: ${initialWrap ? '开' : '关'}</button>
                        <button type="button" class="vcp-text-zoom-tool-btn vcp-zoom-copy-btn" data-vcp-system-control="true" title="复制全部内容">复制内容</button>
                        <button type="button" class="vcp-text-zoom-close" data-vcp-system-control="true" aria-label="关闭" title="关闭 (Esc)">×</button>
                    </div>
                </div>
                <div class="vcp-text-zoom-body">
                    <textarea class="vcp-text-zoom-editor${initialWrap ? ' is-wrapped' : ''}" spellcheck="false" ${isReadOnly ? 'readonly' : ''} placeholder="${escapeHtml(placeholder)}"></textarea>
                </div>
                <div class="vcp-text-zoom-footer">
                    <div class="vcp-text-zoom-hint">
                        <span>提示：实时双向同步${isCodeLike && !isReadOnly ? ' · <kbd>Tab</kbd> 缩进' : ''} · 支持 <kbd>Esc</kbd> 或 <kbd>Ctrl+Enter</kbd> 完成返回</span>
                    </div>
                    <div class="vcp-text-zoom-footer-actions">
                        <button type="button" class="vcp-text-zoom-btn-confirm" data-vcp-system-control="true">完成</button>
                    </div>
                </div>
            </div>
        `;

        doc.body.appendChild(modal);

        const editor = modal.querySelector('.vcp-text-zoom-editor');
        const stats = modal.querySelector('.vcp-text-zoom-stats');
        const statusEl = modal.querySelector('.vcp-text-zoom-status');
        const formatBtn = modal.querySelector('.vcp-zoom-format-btn');
        const wrapBtn = modal.querySelector('.vcp-zoom-wrap-btn');
        const copyBtn = modal.querySelector('.vcp-zoom-copy-btn');
        const closeBtn = modal.querySelector('.vcp-text-zoom-close');
        const confirmBtn = modal.querySelector('.vcp-text-zoom-btn-confirm');

        // 直接赋值 .value 规避 HTML 解析对首行换行符的吞噬
        editor.value = rawVal;
        if (typeof textarea.maxLength === 'number' && textarea.maxLength > 0) {
            editor.maxLength = textarea.maxLength;
        }

        const refreshJsonStatus = () => {
            if (mode !== 'json' || !statusEl) return;
            const res = validateJsonStatus(editor.value);
            if (res.empty) {
                statusEl.hidden = true;
                return;
            }
            statusEl.hidden = false;
            statusEl.textContent = res.text;
            statusEl.title = res.detail || '';
            statusEl.className = `vcp-text-zoom-status ${res.valid ? 'is-valid' : 'is-invalid'}`;
        };
        refreshJsonStatus();

        const syncBackToSource = () => {
            if (isReadOnly) return;
            if (textarea.value !== editor.value) {
                textarea.value = editor.value;
                try {
                    const Evt = win.Event || Event;
                    textarea.dispatchEvent(new Evt('input', { bubbles: true }));
                } catch { /* ignore */ }
            }
            stats.textContent = calcStats(editor.value);
            refreshJsonStatus();
        };

        editor.addEventListener('input', syncBackToSource);

        // 反向监听：若外部脚本在弹窗打开期间更新了原 textarea，同步刷新大屏
        const onExternalSourceInput = () => {
            if (editor.value !== textarea.value) {
                editor.value = textarea.value;
                stats.textContent = calcStats(editor.value);
                refreshJsonStatus();
            }
        };
        textarea.addEventListener('input', onExternalSourceInput);

        if (formatBtn) {
            formatBtn.addEventListener('click', () => {
                const raw = editor.value.trim();
                if (!raw) return;
                try {
                    const parsed = JSON.parse(raw);
                    editor.value = JSON.stringify(parsed, null, 2);
                    syncBackToSource();
                } catch {
                    refreshJsonStatus();
                }
            });
        }

        wrapBtn.addEventListener('click', () => {
            const isWrap = editor.classList.toggle('is-wrapped');
            wrapBtn.classList.toggle('active', isWrap);
            wrapBtn.textContent = `自动换行: ${isWrap ? '开' : '关'}`;
            editor.focus();
        });

        let copyResetTimer = null;
        copyBtn.addEventListener('click', async () => {
            try {
                if (win.navigator?.clipboard?.writeText) {
                    await win.navigator.clipboard.writeText(editor.value);
                } else {
                    editor.select();
                    doc.execCommand?.('copy');
                }
                copyBtn.textContent = '已复制!';
            } catch {
                copyBtn.textContent = '复制失败';
            }
            if (copyResetTimer) win.clearTimeout(copyResetTimer);
            copyResetTimer = win.setTimeout(() => {
                copyBtn.textContent = '复制内容';
                copyResetTimer = null;
            }, 1500);
        });

        // 源节点存活看门狗：一旦父级模态窗被关闭或视图重绘摘除了原 textarea，自动级联销毁放大窗
        let disconnectObserver = null;
        if (typeof win.MutationObserver === 'function' && doc.body) {
            const observer = new win.MutationObserver(() => {
                if (!textarea.isConnected) {
                    closeModal({ restoreFocus: false });
                }
            });
            observer.observe(doc.body, { childList: true, subtree: true });
            disconnectObserver = () => observer.disconnect();
        }

        let floatingHandle = null;
        let disconnectThemeObserver = null;
        let focusTimer = null;
        if (isFloating) {
            floatingHandle = win.VCPFloatingWindow.attach(modal, {
                storageKey: options.storageKey || `vcp_floating_modal_${modal.id}`,
                dragHandleSelector: '.vcp-text-zoom-header',
                minWidth: options.minWidth ?? (isCodeLike ? 760 : 540),
                minHeight: options.minHeight ?? 320,
            }) || null;
            if (typeof win.MutationObserver === 'function') {
                const syncThemeState = () => {
                    const lightNow = detectLightTheme(doc);
                    modal.classList.toggle('light-theme', lightNow);
                    if (lightNow) {
                        modal.dataset.vcpTheme = 'light';
                    } else {
                        delete modal.dataset.vcpTheme;
                    }
                };
                const themeObserver = new win.MutationObserver(syncThemeState);
                const obsOpts = { attributes: true, attributeFilter: ['class', 'data-vcp-theme'] };
                if (doc.documentElement) themeObserver.observe(doc.documentElement, obsOpts);
                if (doc.body) themeObserver.observe(doc.body, obsOpts);
                disconnectThemeObserver = () => themeObserver.disconnect();
            }
            doc.dispatchEvent(new win.CustomEvent('modal-visibility-changed', {
                detail: { modalId: modal.id, active: true, root: modal },
            }));
        }

        let isClosed = false;
        function closeModal(closeOpts = {}) {
            if (isClosed) return;
            isClosed = true;

            const hadFocus = modal.contains(doc.activeElement);

            if (focusTimer) {
                win.clearTimeout(focusTimer);
                focusTimer = null;
            }
            if (copyResetTimer) {
                win.clearTimeout(copyResetTimer);
                copyResetTimer = null;
            }
            if (disconnectObserver) {
                disconnectObserver();
                disconnectObserver = null;
            }
            if (disconnectThemeObserver) {
                disconnectThemeObserver();
                disconnectThemeObserver = null;
            }
            textarea.removeEventListener('input', onExternalSourceInput);
            win.removeEventListener('keydown', onCaptureKeyDown, true);

            // 若整个放大编辑会话产生了实质内容修改，在收起时补发一次冒泡 change 事件，
            // 兼容诸如 task.js 全局设置等仅绑定了 onchange 的表单字段。
            if (!isReadOnly && textarea.isConnected && textarea.value !== initialSnapshot) {
                try {
                    const Evt = win.Event || Event;
                    textarea.dispatchEvent(new Evt('change', { bubbles: true }));
                } catch { /* ignore */ }
            }

            const finalStart = editor.selectionStart ?? editor.value.length;
            const finalEnd = editor.selectionEnd ?? editor.value.length;

            if (floatingHandle) {
                floatingHandle.destroy?.();
                floatingHandle = null;
            }

            modal._closeModal = null;
            modal.classList.remove('active');
            modal.remove();

            if (isFloating) {
                doc.dispatchEvent(new win.CustomEvent('modal-visibility-changed', {
                    detail: { modalId: modal.id, active: false, root: modal },
                }));
            }

            if (closeOpts.restoreFocus !== false && (!isFloating || hadFocus) && textarea.isConnected && !textarea.disabled) {
                try {
                    textarea.focus({ preventScroll: true });
                    textarea.setSelectionRange(finalStart, finalEnd);
                } catch {
                    try { textarea.focus(); } catch { /* ignore */ }
                }
            }

            if (typeof options.onClose === 'function') {
                try { options.onClose(textarea); } catch { /* ignore */ }
            }
        }
        modal._closeModal = closeModal;

        const onCaptureKeyDown = (e) => {
            if (e.isComposing || e.keyCode === 229) return;
            if (isFloating && !modal.contains(doc.activeElement) && !modal.contains(e.target)) return;

            // 代码模式 Tab / Shift+Tab 缩进支持
            if (e.key === 'Tab' && modal.contains(e.target)) {
                if (e.target === editor && isCodeLike && !isReadOnly && !e.ctrlKey && !e.altKey && !e.metaKey) {
                    e.preventDefault();
                    e.stopPropagation();
                    insertTabIndentation(editor, e.shiftKey);
                    return;
                }
            }

            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation?.();
                closeModal();
            } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation?.();
                closeModal();
            }
        };

        // 捕获阶段挂载：确保优先于父级 Modal、EscapeDispatcher 或底层表单的 Ctrl+Enter 提交监听器
        win.addEventListener('keydown', onCaptureKeyDown, true);

        closeBtn.addEventListener('click', () => closeModal());
        confirmBtn.addEventListener('click', () => closeModal());
        if (!isFloating) {
            modal.addEventListener('mousedown', (e) => {
                // 使用 mousedown 判定遮罩点击，防止在编辑器内拖拽选区松手到遮罩外时误关弹窗
                if (e.target === modal) {
                    closeModal();
                }
            });
        }

        focusTimer = win.setTimeout(() => {
            focusTimer = null;
            if (isClosed) return;
            try {
                editor.focus({ preventScroll: true });
                editor.setSelectionRange(initialStart, initialEnd);
            } catch {
                try { editor.focus(); } catch { /* ignore */ }
            }
        }, 16);

        return modal;
    }

    function closeAll(targetDoc, closeOpts) {
        const doc = targetDoc || globalRoot?.document;
        if (!doc) return;
        doc.querySelectorAll('.vcp-text-zoom-modal').forEach((existing) => {
            if (typeof existing._closeModal === 'function') {
                existing._closeModal(closeOpts);
            } else {
                existing.remove();
            }
        });
    }

    /**
     * 为指定 textarea 挂载放大触发按钮与无冲突手势/快捷键
     */
    function attach(textarea, options = {}) {
        if (!textarea || textarea.tagName !== 'TEXTAREA') return null;
        if (ATTACHED_MAP.has(textarea)) {
            return ATTACHED_MAP.get(textarea);
        }

        const doc = textarea.ownerDocument || globalRoot?.document;
        const placement = options.placement || 'auto';
        const dblclickMode = options.dblclickMode || 'smart';
        let triggerBtn = options.button || null;

        const launch = (evt) => {
            if (evt) {
                evt.preventDefault?.();
                evt.stopPropagation();
            }
            return open(textarea, options);
        };

        if (!triggerBtn && placement !== 'none') {
            triggerBtn = createTriggerButton(doc, textarea, options);
            mountTriggerButton(doc, textarea, triggerBtn, placement, options);
        } else if (triggerBtn) {
            triggerBtn.addEventListener('click', launch);
        }

        const onKeyDown = (e) => {
            if (e.isComposing || e.keyCode === 229) return;
            if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'E' || e.key === 'e')) {
                e.preventDefault();
                e.stopPropagation();
                open(textarea, options);
            }
        };

        const onDblClick = (e) => {
            if (dblclickMode === 'off') return;
            if (dblclickMode === 'always') {
                e.stopPropagation();
                open(textarea, options);
                return;
            }
            if (e.altKey) {
                e.preventDefault();
                e.stopPropagation();
                open(textarea, options);
                return;
            }
            if (dblclickMode === 'alt') return;

            // 'smart' 模式：空内容直接打开；非空时若浏览器双击后未选中词汇（如双击框底余白或空行），优雅唤起放大窗
            const val = textarea.value || '';
            if (!val.trim()) {
                e.stopPropagation();
                open(textarea, options);
                return;
            }
            const selStart = textarea.selectionStart ?? 0;
            const selEnd = textarea.selectionEnd ?? 0;
            const selectedText = val.slice(selStart, selEnd);
            if (selStart === selEnd || !selectedText.trim()) {
                e.stopPropagation();
                open(textarea, options);
            }
        };

        textarea.addEventListener('keydown', onKeyDown);
        textarea.addEventListener('dblclick', onDblClick);
        textarea.dataset.vcpZoomAttached = 'true';

        if (!textarea.title) {
            textarea.title = '支持放大编辑 (Ctrl+Shift+E 或 Alt+双击)';
        }

        const handle = {
            textarea,
            button: triggerBtn,
            open: () => open(textarea, options),
            detach() {
                textarea.removeEventListener('keydown', onKeyDown);
                textarea.removeEventListener('dblclick', onDblClick);
                delete textarea.dataset.vcpZoomAttached;
                if (triggerBtn && !options.button) {
                    triggerBtn.remove();
                }
                ATTACHED_MAP.delete(textarea);
            }
        };

        ATTACHED_MAP.set(textarea, handle);
        return handle;
    }

    function createTriggerButton(doc, textarea, options = {}) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'vcp-text-zoom-trigger';
        btn.setAttribute('data-vcp-system-control', 'true');
        btn.setAttribute('data-action', options.actionName || 'vcp-text-zoom');
        const label = options.buttonText ?? '放大编辑';
        const isIconOnly = options.buttonVariant === 'icon' || options.placement === 'corner';
        if (isIconOnly) {
            btn.classList.add('is-icon-only');
            btn.innerHTML = EXPAND_SVG;
        } else {
            btn.innerHTML = `${EXPAND_SVG}<span>${escapeHtml(label)}</span>`;
        }
        btn.title = options.buttonTitle || '放大编辑 (Ctrl+Shift+E / Alt+双击)';
        btn.setAttribute('aria-label', options.buttonAriaLabel || '放大编辑');
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            open(textarea, options);
        });
        return btn;
    }

    function mountTriggerButton(doc, textarea, btn, placement, options = {}) {
        const HTMLElementCtor = doc.defaultView?.HTMLElement || (typeof HTMLElement !== 'undefined' ? HTMLElement : null);
        if (HTMLElementCtor && options.headerTarget instanceof HTMLElementCtor) {
            options.headerTarget.appendChild(btn);
            return;
        }

        if (placement === 'corner') {
            mountAsCornerButton(doc, textarea, btn, options);
            return;
        }

        const prev = textarea.previousElementSibling;
        if (prev && prev.tagName === 'LABEL' && !prev.contains(textarea)) {
            const row = doc.createElement('div');
            row.className = 'vcp-text-zoom-label-row';
            prev.parentNode.insertBefore(row, prev);
            row.appendChild(prev);
            row.appendChild(btn);
            return;
        }

        const parentLabel = textarea.parentElement;
        if (parentLabel && parentLabel.tagName === 'LABEL') {
            const firstSpan = parentLabel.querySelector(':scope > span:first-child');
            if (firstSpan && firstSpan.nextElementSibling === textarea) {
                const row = doc.createElement('span');
                row.className = 'vcp-text-zoom-label-row';
                parentLabel.insertBefore(row, firstSpan);
                row.appendChild(firstSpan);
                row.appendChild(btn);
                return;
            }
        }

        btn.classList.add('is-icon-only');
        btn.innerHTML = EXPAND_SVG;
        mountAsCornerButton(doc, textarea, btn, options);
    }

    function mountAsCornerButton(doc, textarea, btn, options = {}) {
        btn.classList.add('is-corner', 'is-icon-only');
        btn.innerHTML = EXPAND_SVG;
        if (options.cornerOffset === 'sm') btn.classList.add('offset-right-sm');
        if (options.cornerOffset === 'md') btn.classList.add('offset-right-md');

        const parent = textarea.parentElement;
        if (!parent) return;

        const existingHostClasses = ['textarea-container', 'zc-commit-message-wrap', 'vcp-text-zoom-corner-host'];
        if (existingHostClasses.some((cls) => parent.classList?.contains(cls))) {
            parent.appendChild(btn);
            return;
        }

        const wrapper = doc.createElement('div');
        wrapper.className = 'vcp-text-zoom-corner-host';
        if (textarea.style?.flex) {
            wrapper.style.flex = textarea.style.flex;
            wrapper.style.display = 'flex';
            wrapper.style.flexDirection = 'column';
        }
        parent.insertBefore(wrapper, textarea);
        wrapper.appendChild(textarea);
        wrapper.appendChild(btn);
    }

    function attachAll(rootEl, selector = 'textarea[data-vcp-zoom]', options = {}) {
        const scope = rootEl || globalRoot?.document;
        if (!scope?.querySelectorAll) return [];
        const nodes = Array.from(scope.querySelectorAll(selector));
        return nodes.map((node) => attach(node, options)).filter(Boolean);
    }

    return Object.freeze({
        MODAL_ID,
        TITLE_ID,
        open,
        closeAll,
        attach,
        attachAll,
        calcStats,
        validateJsonStatus
    });
});
