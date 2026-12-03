// modules/shared/oversize-file-modal.js
// VChat 大体积文本源文件 (>1MB) 发送确认勾选弹窗（UMD：主窗口、副屏与测试环境零依赖共享）

(function installVCPOversizeFileModal(root, factory) {
    'use strict';
    const api = factory(root);
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.VCPOversizeFileModal = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function createVCPOversizeFileModal(globalRoot) {
    'use strict';

    const STYLE_ID = 'vcp-oversize-source-modal-styles';

    function formatFileSize(bytes) {
        const value = Number(bytes) || 0;
        if (value < 1024) return `${value} B`;
        if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
        return `${(value / (1024 * 1024)).toFixed(2)} MB`;
    }

    function ensureStyles(doc) {
        if (!doc || doc.getElementById(STYLE_ID)) return;
        const style = doc.createElement('style');
        style.id = STYLE_ID;
        style.textContent = [
            '.vcp-oversize-modal-overlay{position:fixed;inset:0;z-index:10050;display:flex;align-items:center;justify-content:center;padding:20px;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,0.46));backdrop-filter:blur(4px);}',
            '.vcp-oversize-modal-dialog{width:min(580px,96vw);max-height:82vh;display:flex;flex-direction:column;border-radius:18px;background:var(--dsw-alias-bg-layer-2,var(--secondary-bg,#1e1f26));color:var(--dsw-alias-label-primary,var(--primary-text,#f2f3f5));border:1px solid var(--border-color,rgba(255,255,255,0.12));box-shadow:0 18px 48px rgba(0,0,0,0.38);overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;}',
            '.vcp-oversize-modal-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:18px 22px 12px;border-bottom:1px solid var(--border-color,rgba(255,255,255,0.08));}',
            '.vcp-oversize-modal-title{margin:0;font-size:16px;font-weight:600;line-height:1.4;}',
            '.vcp-oversize-modal-close{width:28px;height:28px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,var(--secondary-text,#9ca3af));cursor:pointer;font-size:18px;line-height:1;display:inline-flex;align-items:center;justify-content:center;}',
            '.vcp-oversize-modal-close:hover{background:rgba(128,128,128,0.15);}',
            '.vcp-oversize-modal-desc{margin:0;padding:12px 22px 8px;font-size:13.2px;line-height:1.6;color:var(--dsw-alias-label-secondary,var(--secondary-text,#b5bac1));}',
            '.vcp-oversize-modal-toolbar{display:flex;align-items:center;gap:8px;padding:4px 22px 10px;flex-wrap:wrap;}',
            '.vcp-oversize-tool-btn{border:1px solid var(--border-color,rgba(128,128,128,0.28));background:var(--accent-bg,rgba(128,128,128,0.1));color:inherit;border-radius:8px;padding:4px 11px;font-size:12.2px;font-weight:500;cursor:pointer;}',
            '.vcp-oversize-tool-btn:hover{background:rgba(128,128,128,0.2);}',
            '.vcp-oversize-summary{margin-left:auto;font-size:12.2px;color:var(--dsw-alias-label-secondary,var(--secondary-text,#9ca3af));}',
            '.vcp-oversize-list{list-style:none;margin:0;padding:4px 22px 12px;overflow-y:auto;display:flex;flex-direction:column;gap:7px;max-height:44vh;}',
            '.vcp-oversize-item{display:flex;align-items:flex-start;gap:10px;padding:9px 12px;border-radius:10px;border:1px solid var(--border-color,rgba(128,128,128,0.18));background:var(--panel-bg,rgba(128,128,128,0.06));cursor:pointer;user-select:none;}',
            '.vcp-oversize-item:hover{border-color:rgba(255,159,67,0.45);}',
            '.vcp-oversize-item.is-disabled{opacity:0.62;cursor:not-allowed;}',
            '.vcp-oversize-checkbox{margin-top:3px;width:15px;height:15px;flex:none;accent-color:#ff9f43;cursor:pointer;}',
            '.vcp-oversize-info{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;}',
            '.vcp-oversize-name-row{display:flex;align-items:center;justify-content:space-between;gap:8px;}',
            '.vcp-oversize-name{font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
            '.vcp-oversize-size{flex:none;font-size:11.5px;font-weight:600;padding:1.5px 7px;border-radius:6px;background:rgba(255,159,67,0.16);color:#ffb366;border:1px solid rgba(255,159,67,0.34);}',
            '.vcp-oversize-path{font-family:Consolas,"JetBrains Mono",monospace;font-size:11.6px;color:var(--dsw-alias-label-secondary,var(--secondary-text,#9ca3af));word-break:break-all;line-height:1.45;}',
            '.vcp-oversize-foot{display:flex;align-items:center;justify-content:flex-end;gap:10px;padding:12px 22px 18px;border-top:1px solid var(--border-color,rgba(255,255,255,0.08));}',
            '.vcp-oversize-btn{border-radius:9px;padding:7px 16px;font-size:13px;font-weight:600;cursor:pointer;border:1px solid transparent;}',
            '.vcp-oversize-btn-cancel{background:transparent;border-color:var(--border-color,rgba(128,128,128,0.3));color:inherit;}',
            '.vcp-oversize-btn-cancel:hover{background:rgba(128,128,128,0.14);}',
            '.vcp-oversize-btn-confirm{background:#e68a2e;color:#ffffff;border-color:#e68a2e;}',
            '.vcp-oversize-btn-confirm:hover{background:#d47a20;}',
        ].join('\n');
        (doc.head || doc.documentElement).appendChild(style);
    }

    /**
     * 弹出大体积文本文件发送确认框。
     * @param {Array<{path: string, name?: string, size: number, hardCapExceeded?: boolean}>} candidates
     * @param {object} [options]
     * @param {Document} [options.document]
     * @param {number} [options.thresholdBytes=1048576]
     * @returns {Promise<{confirmed: boolean, selectedPaths: string[]}>}
     */
    function confirmOversizeSourceFiles(candidates, options = {}) {
        const items = Array.isArray(candidates) ? candidates.filter(c => c && typeof c.path === 'string') : [];
        if (items.length === 0) {
            return Promise.resolve({ confirmed: true, selectedPaths: [] });
        }

        const doc = options.document || globalRoot?.document;
        if (!doc || !doc.body) {
            return Promise.resolve({
                confirmed: true,
                selectedPaths: items.filter(item => !item.hardCapExceeded).map(item => item.path),
            });
        }

        ensureStyles(doc);
        const thresholdMb = ((Number(options.thresholdBytes) || 1024 * 1024) / (1024 * 1024)).toFixed(2);

        return new Promise((resolve) => {
            const previousFocus = doc.activeElement;
            const selected = new Set(items.filter(item => !item.hardCapExceeded).map(item => item.path));

            const overlay = doc.createElement('div');
            overlay.className = 'vcp-oversize-modal-overlay';

            const dialog = doc.createElement('div');
            dialog.className = 'vcp-oversize-modal-dialog';
            dialog.setAttribute('role', 'dialog');
            dialog.setAttribute('aria-modal', 'true');
            const titleId = `vcp-oversize-title-${Date.now()}`;
            dialog.setAttribute('aria-labelledby', titleId);

            const head = doc.createElement('div');
            head.className = 'vcp-oversize-modal-head';
            const title = doc.createElement('h3');
            title.id = titleId;
            title.className = 'vcp-oversize-modal-title';
            title.textContent = '大体积文本文件发送确认';
            const closeBtn = doc.createElement('button');
            closeBtn.type = 'button';
            closeBtn.className = 'vcp-oversize-modal-close';
            closeBtn.setAttribute('aria-label', '关闭');
            closeBtn.textContent = '×';
            head.append(title, closeBtn);

            const desc = doc.createElement('p');
            desc.className = 'vcp-oversize-modal-desc';
            desc.textContent = `以下文本文件超出了 ${thresholdMb} MB 常规实时引用阈值。请勾选需要继续发送的文件；未勾选的文件将自动跳过，便于按需控制上下文体积。`;

            const toolbar = doc.createElement('div');
            toolbar.className = 'vcp-oversize-modal-toolbar';
            const selectAllBtn = doc.createElement('button');
            selectAllBtn.type = 'button';
            selectAllBtn.className = 'vcp-oversize-tool-btn';
            selectAllBtn.dataset.action = 'select-all';
            selectAllBtn.textContent = '全选';

            const clearAllBtn = doc.createElement('button');
            clearAllBtn.type = 'button';
            clearAllBtn.className = 'vcp-oversize-tool-btn';
            clearAllBtn.dataset.action = 'clear-all';
            clearAllBtn.textContent = '取消全选';

            const summary = doc.createElement('span');
            summary.className = 'vcp-oversize-summary';
            toolbar.append(selectAllBtn, clearAllBtn, summary);

            const list = doc.createElement('ul');
            list.className = 'vcp-oversize-list';
            const checkboxes = new Map();

            items.forEach((item) => {
                const li = doc.createElement('li');
                const rowLabel = doc.createElement('label');
                rowLabel.className = `vcp-oversize-item${item.hardCapExceeded ? ' is-disabled' : ''}`;

                const cb = doc.createElement('input');
                cb.type = 'checkbox';
                cb.className = 'vcp-oversize-checkbox';
                cb.checked = selected.has(item.path);
                cb.disabled = Boolean(item.hardCapExceeded);
                cb.dataset.filePath = item.path;
                checkboxes.set(item.path, cb);

                const info = doc.createElement('div');
                info.className = 'vcp-oversize-info';

                const nameRow = doc.createElement('div');
                nameRow.className = 'vcp-oversize-name-row';
                const nameSpan = doc.createElement('span');
                nameSpan.className = 'vcp-oversize-name';
                nameSpan.textContent = item.name || item.path.split(/[\\/]/).pop() || item.path;
                const sizeSpan = doc.createElement('span');
                sizeSpan.className = 'vcp-oversize-size';
                sizeSpan.textContent = formatFileSize(item.size);
                nameRow.append(nameSpan, sizeSpan);

                const pathDiv = doc.createElement('div');
                pathDiv.className = 'vcp-oversize-path';
                pathDiv.textContent = item.hardCapExceeded
                    ? `${item.path}（超出 32 MB 内存安全上限，不可直接整份内联）`
                    : item.path;

                info.append(nameRow, pathDiv);
                rowLabel.append(cb, info);
                li.appendChild(rowLabel);
                list.appendChild(li);

                cb.addEventListener('change', () => {
                    if (cb.checked) selected.add(item.path);
                    else selected.delete(item.path);
                    syncState();
                });
            });

            const foot = doc.createElement('div');
            foot.className = 'vcp-oversize-foot';
            const cancelBtn = doc.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'vcp-oversize-btn vcp-oversize-btn-cancel';
            cancelBtn.dataset.action = 'cancel';
            cancelBtn.textContent = '取消';

            const confirmBtn = doc.createElement('button');
            confirmBtn.type = 'button';
            confirmBtn.className = 'vcp-oversize-btn vcp-oversize-btn-confirm';
            confirmBtn.dataset.action = 'confirm';
            foot.append(cancelBtn, confirmBtn);

            function syncState() {
                let totalBytes = 0;
                for (const item of items) {
                    const checked = selected.has(item.path);
                    const cb = checkboxes.get(item.path);
                    if (cb && cb.checked !== checked) cb.checked = checked;
                    if (checked) totalBytes += Number(item.size) || 0;
                }
                summary.textContent = `已选 ${selected.size} / ${items.length} 个文件（共 ${formatFileSize(totalBytes)}）`;
                confirmBtn.textContent = selected.size > 0
                    ? `继续发送已勾选文件 (${selected.size})`
                    : '跳过以上超限文件并继续';
            }

            let settled = false;
            function finish(confirmed) {
                if (settled) return;
                settled = true;
                doc.removeEventListener('keydown', onKeyDown, true);
                overlay.remove();
                if (previousFocus && typeof previousFocus.focus === 'function' && previousFocus.isConnected) {
                    try { previousFocus.focus(); } catch { /* ignore */ }
                }
                resolve({
                    confirmed,
                    selectedPaths: confirmed ? items.filter(item => selected.has(item.path)).map(item => item.path) : [],
                });
            }

            selectAllBtn.addEventListener('click', () => {
                items.forEach((item) => {
                    if (!item.hardCapExceeded) selected.add(item.path);
                });
                syncState();
            });

            clearAllBtn.addEventListener('click', () => {
                selected.clear();
                syncState();
            });

            closeBtn.addEventListener('click', () => finish(false));
            cancelBtn.addEventListener('click', () => finish(false));
            confirmBtn.addEventListener('click', () => finish(true));
            overlay.addEventListener('click', (e) => {
                if (e.target === overlay) finish(false);
            });

            const onKeyDown = (e) => {
                if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    finish(false);
                }
            };
            doc.addEventListener('keydown', onKeyDown, true);

            syncState();
            dialog.append(head, desc, toolbar, list, foot);
            overlay.appendChild(dialog);
            doc.body.appendChild(overlay);
            confirmBtn.focus();
        });
    }

    return Object.freeze({
        formatFileSize,
        confirmOversizeSourceFiles,
    });
});