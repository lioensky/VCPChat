// modules/shared/modal-shell.js
// VChat 通用零依赖模态决策弹窗底座（UMD：主窗、副屏、独立子窗与 JSDOM 测试共享）
// 核心契约：
//   1. 同步挂载 DOM（零首帧闪烁与测试同步可见），并行申请 topTabManager.acquireOverlay 隐藏原生 WebContentsView，
//      并在关闭/异常/提前关闭全路径上保证至多释放一次、绝不泄漏 Overlay 租约；
//   2. 内置每文档 LIFO（后进先出）模态栈与 window 捕获级键盘分发器（早于 document 层的 EscapeDispatcher，
//      且多层模态叠加时严格仅关闭最顶层弹窗），支持 Tab 焦点循环与安全焦点归还；
//   3. 支持 singletonKey 单例防重入、自定义 zIndex、框内拖拽选字防误关遮罩，以及深浅双主题高对比度自适应。

(function installVCPModalShell(root, factory) {
    'use strict';
    const api = root?.VCPModalShell || factory(root);
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.VCPModalShell = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function createVCPModalShell(globalRoot) {
    'use strict';

    const STYLE_ID = 'vcp-modal-shell-styles';
    const activeSingletons = new WeakMap(); // Document -> Map<string, Promise<any>>
    const activeModalStacks = new WeakMap(); // Document -> { entries: Array<{ onKeyDown: Function }>, detach: Function|null }

    function ensureStyles(doc) {
        if (!doc || doc.getElementById(STYLE_ID)) return;
        const style = doc.createElement('style');
        style.id = STYLE_ID;
        style.textContent = [
            '.vcp-modal-shell-overlay{position:fixed;inset:0;z-index:12100;display:flex;align-items:center;justify-content:center;padding:20px;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,0.48));backdrop-filter:blur(4px);}',
            '.vcp-modal-shell-dialog{width:min(560px,96vw);max-height:84vh;display:flex;flex-direction:column;border-radius:18px;background:var(--dsw-alias-bg-layer-2,var(--secondary-bg,#1e1f26));color:var(--dsw-alias-label-primary,var(--primary-text,#f2f3f5));border:1px solid var(--border-color,rgba(255,255,255,0.12));box-shadow:0 18px 48px rgba(0,0,0,0.42);overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;}',
            '.vcp-modal-shell-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:18px 22px 12px;border-bottom:1px solid var(--border-color,rgba(255,255,255,0.08));}',
            '.vcp-modal-shell-title-wrap{display:flex;align-items:center;gap:10px;min-width:0;flex-wrap:wrap;}',
            '.vcp-modal-shell-title{margin:0;font-size:16px;font-weight:600;line-height:1.4;}',
            '.vcp-modal-shell-badge{font-size:11.5px;font-weight:600;padding:2px 9px;border-radius:999px;background:rgba(92,225,230,0.14);color:#67e8f9;border:1px solid rgba(92,225,230,0.34);white-space:nowrap;}',
            '.vcp-modal-shell-badge.is-warning{background:rgba(255,159,67,0.16);color:#ffb366;border-color:rgba(255,159,67,0.38);}',
            '.vcp-modal-shell-close{width:28px;height:28px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,var(--secondary-text,#9ca3af));cursor:pointer;font-size:18px;line-height:1;display:inline-flex;align-items:center;justify-content:center;flex:none;}',
            '.vcp-modal-shell-close:hover{background:rgba(128,128,128,0.16);}',
            '.vcp-modal-shell-body{padding:14px 22px 12px;overflow-y:auto;display:flex;flex-direction:column;gap:10px;}',
            '.vcp-modal-shell-desc{margin:0;font-size:13px;line-height:1.62;color:var(--dsw-alias-label-secondary,var(--secondary-text,#b5bac1));}',
            '.vcp-modal-shell-options{display:flex;flex-direction:column;gap:8px;}',
            '.vcp-modal-shell-choice{text-align:left;width:100%;display:flex;align-items:flex-start;gap:11px;padding:11px 14px;border-radius:12px;border:1px solid var(--border-color,rgba(128,128,128,0.24));background:var(--panel-bg,rgba(128,128,128,0.06));color:inherit;cursor:pointer;transition:border-color 0.16s ease,background-color 0.16s ease,transform 0.12s ease;}',
            '.vcp-modal-shell-choice:hover:not(:disabled){border-color:rgba(255,159,67,0.62);background:rgba(255,159,67,0.1);transform:translateY(-1px);}',
            '.vcp-modal-shell-choice.is-primary{border-color:rgba(255,159,67,0.46);background:rgba(255,159,67,0.08);}',
            '.vcp-modal-shell-choice.is-danger{border-color:rgba(244,63,94,0.34);background:rgba(244,63,94,0.07);}',
            '.vcp-modal-shell-choice.is-danger:hover:not(:disabled){border-color:rgba(244,63,94,0.68);background:rgba(244,63,94,0.14);}',
            '.vcp-modal-shell-choice:disabled{opacity:0.48;cursor:not-allowed;}',
            '.vcp-modal-shell-choice-icon{font-size:16px;line-height:1.3;flex:none;}',
            '.vcp-modal-shell-choice-body{display:flex;flex-direction:column;gap:2px;min-width:0;}',
            '.vcp-modal-shell-choice-title{font-size:13.4px;font-weight:600;}',
            '.vcp-modal-shell-choice-desc{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,var(--secondary-text,#9ca3af));}',
            '.vcp-modal-shell-foot{display:flex;align-items:center;justify-content:flex-end;gap:10px;padding:11px 22px 16px;border-top:1px solid var(--border-color,rgba(255,255,255,0.08));}',
            '.vcp-modal-shell-cancel{border-radius:9px;padding:7px 16px;font-size:13px;font-weight:600;cursor:pointer;border:1px solid var(--border-color,rgba(128,128,128,0.3));background:transparent;color:inherit;}',
            '.vcp-modal-shell-cancel:hover{background:rgba(128,128,128,0.14);}',
            ':is(body.light-theme,html.light-theme,[data-vcp-theme="light"]) .vcp-modal-shell-dialog{background:var(--dsw-alias-bg-layer-2,var(--secondary-bg,#ffffff));color:var(--dsw-alias-label-primary,var(--primary-text,#1f2329));border-color:var(--border-color,rgba(15,23,42,0.12));box-shadow:0 18px 48px rgba(15,23,42,0.16);}',
            ':is(body.light-theme,html.light-theme,[data-vcp-theme="light"]) .vcp-modal-shell-desc,:is(body.light-theme,html.light-theme,[data-vcp-theme="light"]) .vcp-modal-shell-choice-desc{color:var(--dsw-alias-label-secondary,var(--secondary-text,#4b5563));}',
            ':is(body.light-theme,html.light-theme,[data-vcp-theme="light"]) .vcp-modal-shell-badge{background:rgba(6,182,212,0.12);color:#0e7490;border-color:rgba(8,145,178,0.34);}',
            ':is(body.light-theme,html.light-theme,[data-vcp-theme="light"]) .vcp-modal-shell-badge.is-warning{background:rgba(245,158,11,0.14);color:#b45309;border-color:rgba(217,119,6,0.38);}',
        ].join('\n');
        (doc.head || doc.documentElement).appendChild(style);
    }

    function getSingletonMap(doc) {
        let map = activeSingletons.get(doc);
        if (!map) {
            map = new Map();
            activeSingletons.set(doc, map);
        }
        return map;
    }

    function pushModalStack(doc, win, entry) {
        let stackState = activeModalStacks.get(doc);
        if (!stackState) {
            stackState = { entries: [], detach: null };
            activeModalStacks.set(doc, stackState);
        }
        // Equal priority keeps opening order; explicit z-index also determines Escape/focus.
        const next = stackState.entries.findIndex(item => item.zIndex > entry.zIndex);
        stackState.entries.splice(next < 0 ? stackState.entries.length : next, 0, entry);
        if (!stackState.detach) {
            const keyTarget = (win && typeof win.addEventListener === 'function') ? win : doc;
            const seenEvents = new WeakSet();
            const dispatchTopKeyDown = (event) => {
                if (event && typeof event === 'object') {
                    if (seenEvents.has(event)) return;
                    seenEvents.add(event);
                }
                const top = stackState.entries[stackState.entries.length - 1];
                if (top && typeof top.onKeyDown === 'function') {
                    top.onKeyDown(event);
                }
            };
            keyTarget.addEventListener('keydown', dispatchTopKeyDown, true);
            if (keyTarget !== doc) {
                doc.addEventListener('keydown', dispatchTopKeyDown, true);
            }
            stackState.detach = () => {
                keyTarget.removeEventListener('keydown', dispatchTopKeyDown, true);
                if (keyTarget !== doc) {
                    doc.removeEventListener('keydown', dispatchTopKeyDown, true);
                }
            };
        }
        const isTop = () => stackState.entries.at(-1) === entry;
        const release = () => {
            const idx = stackState.entries.indexOf(entry);
            if (idx >= 0) {
                stackState.entries.splice(idx, 1);
            }
            if (stackState.entries.length === 0 && stackState.detach) {
                stackState.detach();
                stackState.detach = null;
            }
        };
        return { isTop, release, top: () => stackState.entries.at(-1) };
    }

    function getFocusableNodes(dialog) {
        return [...dialog.querySelectorAll('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [href], [tabindex]:not([tabindex="-1"])')];
    }

    /**
     * 打开通用决策弹窗并等待用户选择结果。
     */
    function openActionDialog(options = {}) {
        const doc = options.document || globalRoot?.document;
        const cancelValue = 'cancelValue' in options ? options.cancelValue : null;
        if (!doc || !doc.body) {
            return Promise.resolve(cancelValue);
        }

        const singletonKey = typeof options.singletonKey === 'string' && options.singletonKey
            ? options.singletonKey
            : '';
        const singletonMap = singletonKey ? getSingletonMap(doc) : null;
        if (singletonMap && singletonMap.has(singletonKey)) {
            return singletonMap.get(singletonKey);
        }

        ensureStyles(doc);
        const win = doc.defaultView || globalRoot;

        const promise = new Promise((resolve) => {
            const previousFocus = doc.activeElement;
            const overlayOwner = Symbol(`vcp-modal-shell:${singletonKey || 'dialog'}`);
            let overlayRequested = false;
            let settled = false;

            const topTabManager = win?.topTabManager || globalRoot?.topTabManager || null;
            const canAcquireOverlay = Boolean(
                topTabManager
                && typeof topTabManager.acquireOverlay === 'function'
                && (typeof topTabManager.isMounted !== 'function' || topTabManager.isMounted() === true)
            );
            const releaseOverlayOnce = () => {
                if (!overlayRequested) return;
                overlayRequested = false;
                try {
                    topTabManager?.releaseOverlay?.(overlayOwner);
                } catch (err) {
                    console.warn('[VCPModalShell] releaseOverlay failed:', err);
                }
            };

            const overlay = doc.createElement('div');
            overlay.className = ['vcp-modal-shell-overlay', options.overlayClass || ''].filter(Boolean).join(' ');
            overlay.dataset.vcpModalShell = 'true';
            if (singletonKey) overlay.dataset.vcpModalKey = singletonKey;
            const zIndex = Number.isFinite(options.zIndex) ? Math.round(options.zIndex) : 12100;
            overlay.style.zIndex = String(zIndex);

            const dialog = doc.createElement('div');
            dialog.className = ['vcp-modal-shell-dialog', options.dialogClass || ''].filter(Boolean).join(' ');
            dialog.setAttribute('role', 'dialog');
            dialog.setAttribute('aria-modal', 'true');
            if (Number.isFinite(options.maxWidth) && options.maxWidth > 200) {
                dialog.style.width = `min(${Math.round(options.maxWidth)}px, 96vw)`;
            }
            const titleId = `vcp-modal-shell-title-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
            dialog.setAttribute('aria-labelledby', titleId);

            const head = doc.createElement('div');
            head.className = 'vcp-modal-shell-head';
            const titleWrap = doc.createElement('div');
            titleWrap.className = 'vcp-modal-shell-title-wrap';
            const title = doc.createElement('h3');
            title.id = titleId;
            title.className = 'vcp-modal-shell-title';
            title.textContent = options.title || '请确认';
            titleWrap.appendChild(title);

            if (options.badgeText) {
                const badge = doc.createElement('span');
                badge.className = `vcp-modal-shell-badge${options.badgeVariant === 'warning' ? ' is-warning' : ''}`;
                badge.textContent = options.badgeText;
                titleWrap.appendChild(badge);
            }

            const closeBtn = doc.createElement('button');
            closeBtn.type = 'button';
            closeBtn.className = 'vcp-modal-shell-close';
            closeBtn.setAttribute('aria-label', options.cancelText || '取消');
            closeBtn.textContent = '×';
            head.append(titleWrap, closeBtn);

            const body = doc.createElement('div');
            body.className = 'vcp-modal-shell-body';

            if (options.description) {
                const desc = doc.createElement('p');
                desc.className = 'vcp-modal-shell-desc';
                desc.textContent = options.description;
                body.appendChild(desc);
            }

            if (Array.isArray(options.bodyNodes)) {
                for (const item of options.bodyNodes) {
                    const node = typeof item === 'function' ? item(doc) : item;
                    if (node) body.appendChild(node);
                }
            }

            const choiceButtons = [];
            if (Array.isArray(options.choices) && options.choices.length > 0) {
                const optionsBox = doc.createElement('div');
                optionsBox.className = 'vcp-modal-shell-options';
                for (const choice of options.choices) {
                    if (!choice) continue;
                    const btn = doc.createElement('button');
                    btn.type = 'button';
                    btn.className = [
                        'vcp-modal-shell-choice',
                        options.choiceClass || '',
                        choice.primary ? 'is-primary' : '',
                        choice.danger ? 'is-danger' : '',
                    ].filter(Boolean).join(' ');
                    btn.disabled = Boolean(choice.disabled);
                    if (choice.dataset && typeof choice.dataset === 'object') {
                        for (const [k, v] of Object.entries(choice.dataset)) {
                            btn.dataset[k] = String(v);
                        }
                    }
                    if (choice.icon) {
                        const ic = doc.createElement('span');
                        ic.className = 'vcp-modal-shell-choice-icon';
                        ic.setAttribute('aria-hidden', 'true');
                        ic.textContent = choice.icon;
                        btn.appendChild(ic);
                    }
                    const cb = doc.createElement('span');
                    cb.className = 'vcp-modal-shell-choice-body';
                    const ct = doc.createElement('span');
                    ct.className = 'vcp-modal-shell-choice-title';
                    ct.textContent = choice.title || '';
                    cb.appendChild(ct);
                    if (choice.description) {
                        const cd = doc.createElement('span');
                        cd.className = 'vcp-modal-shell-choice-desc';
                        cd.textContent = choice.description;
                        cb.appendChild(cd);
                    }
                    btn.appendChild(cb);
                    btn.addEventListener('click', () => finish(choice.value));
                    optionsBox.appendChild(btn);
                    choiceButtons.push(btn);
                }
                body.appendChild(optionsBox);
            }

            const foot = doc.createElement('div');
            foot.className = 'vcp-modal-shell-foot';
            const cancelBtn = doc.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = ['vcp-modal-shell-cancel', options.cancelClass || ''].filter(Boolean).join(' ');
            cancelBtn.textContent = options.cancelText || '取消';
            foot.appendChild(cancelBtn);

            dialog.append(head, body, foot);
            overlay.appendChild(dialog);

            const onKeyDown = (event) => {
                if (event.key === 'Escape' && options.closeOnEscape !== false) {
                    event.preventDefault();
                    event.stopPropagation();
                    event.stopImmediatePropagation?.();
                    finish(cancelValue);
                    return;
                }
                if (event.key === 'Tab') {
                    const focusables = getFocusableNodes(dialog);
                    if (focusables.length === 0) return;
                    const first = focusables[0];
                    const last = focusables[focusables.length - 1];
                    const activeEl = doc.activeElement;
                    if (event.shiftKey) {
                        if (activeEl === first || !dialog.contains(activeEl)) {
                            event.preventDefault();
                            last.focus();
                        }
                    } else if (activeEl === last || !dialog.contains(activeEl)) {
                        event.preventDefault();
                        first.focus();
                    }
                }
            };

            const focusInitial = () => (choiceButtons.find(btn => !btn.disabled) || cancelBtn).focus();
            const stack = pushModalStack(doc, win, { onKeyDown, zIndex, dialog, focusInitial });

            function finish(result) {
                if (settled) return;
                settled = true;
                const wasTop = stack.isTop();
                stack.release();
                overlay.remove();
                releaseOverlayOnce();
                try {
                    const next = stack.top();
                    if (wasTop && next && !next.dialog.contains(previousFocus)) next.focusInitial();
                    else if (wasTop && previousFocus?.isConnected) previousFocus.focus();
                } catch {
                    // ignore focus restoration failure
                }
                resolve(result);
            }

            closeBtn.addEventListener('click', () => finish(cancelValue));
            cancelBtn.addEventListener('click', () => finish(cancelValue));
            if (options.closeOnBackdrop !== false) {
                let pointerDownInsideDialog = false;
                dialog.addEventListener('mousedown', () => {
                    pointerDownInsideDialog = true;
                });
                overlay.addEventListener('mousedown', (event) => {
                    if (event.target === overlay) pointerDownInsideDialog = false;
                });
                overlay.addEventListener('click', (event) => {
                    const draggedFromDialog = pointerDownInsideDialog;
                    pointerDownInsideDialog = false;
                    if (event.target === overlay && !draggedFromDialog) {
                        finish(cancelValue);
                    }
                });
            }

            doc.body.appendChild(overlay);
            // The coordinator registers the owner before waiting for hide IPC.
            if (canAcquireOverlay && !settled) {
                void Promise.resolve().then(() => {
                    if (settled) return;
                    overlayRequested = true;
                    return topTabManager.acquireOverlay(overlayOwner);
                }).catch(err => {
                    releaseOverlayOnce();
                    console.warn('[VCPModalShell] acquireOverlay failed:', err);
                });
            }
            try {
                if (stack.isTop()) focusInitial();
            } catch {
                // ignore focus errors in headless DOM
            }
        });

        if (singletonMap) {
            singletonMap.set(singletonKey, promise);
            const clear = () => {
                if (singletonMap.get(singletonKey) === promise) singletonMap.delete(singletonKey);
            };
            void promise.then(clear, clear);
        }
        return promise;
    }

    return Object.freeze({
        openActionDialog,
        ensureStyles,
    });
});
