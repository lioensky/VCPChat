/**
 * VCPdesktop - 挂件管理核心模块
 * 负责：挂件创建/删除/内容管理、Shadow DOM 隔离、内联脚本/样式处理、自动尺寸调整
 */

'use strict';

(function () {
    const { state, CONSTANTS, domRefs, drag, zIndex } = window.VCPDesktop;
    const removingWidgetIds = new Set();
    const REMOVE_FALLBACK_MS = 450;

    // 挂件原始源码：模块私有。挂件脚本可以改写 widgetData.contentBuffer（ViewWidgetSource 读回法依赖这一点），
    // 但收藏与自动保存一律取这里的原文，挂件无法篡改写盘内容。
    const widgetSources = new WeakMap();

    function extractDeclarativeSpec(rawContent) {
        if (typeof rawContent !== 'string') return null;
        const trimmed = rawContent.trim();
        if (!trimmed) return null;
        const jsonText = trimmed.startsWith('{')
            ? trimmed
            : trimmed.match(/<script[^>]*type=["']application\/vcp-widget\+json["'][^>]*>([\s\S]*?)<\/script>/i)?.[1]?.trim();
        if (!jsonText) return null;
        try { const p = JSON.parse(jsonText); return p?.kind === 'vcp-widget' ? p : null; } catch { return null; }
    }

    const looksLikeStreamingDeclarativeJson = (s) => typeof s === 'string' && s.trim().startsWith('{') && /"kind"\s*:\s*"vcp-widget/.test(s);

    function ensureWidgetScope(widgetData, widgetId) {
        if (!widgetData) return null;
        if (!widgetData._scope?.active) {
            const Ctor = (window.VCPLifecycle || globalThis.VCPLifecycle)?.LifecycleScope;
            if (typeof Ctor === 'function') widgetData._scope = new Ctor(`desktop-widget:${widgetId}`);
        }
        return widgetData._scope || null;
    }

    function createWidgetVcpApi(widgetId) {
        const factory = window.__vcpCreateScopedApi || window.VCPDesktop?.vcpApi?.createScoped;
        if (typeof factory !== 'function') {
            return { fetch: (e, o) => window.__vcpProxyFetch(e, o), post: (m, o) => window.__vcpProxyPost(m, o), weather: () => window.__vcpProxyFetch('/admin_api/weather') };
        }
        return factory(() => {
            const wd = state.widgets.get(widgetId);
            return wd ? { widgetId, trustedHost: Boolean(wd.trustedHost && !wd._sandboxFrame), scope: ensureWidgetScope(wd, widgetId), onBusyChange: (d) => { wd._inFlightCount = Math.max(0, (wd._inFlightCount || 0) + d); wd._lastActiveAt = Date.now(); } } : { widgetId };
        });
    }
    window.__vcpCreateWidgetApi = createWidgetVcpApi;

    /**
     * 写入挂件源码（同时更新 contentBuffer 与私有原文）
     * @param {object} widgetData
     * @param {string} html
     */
    function setWidgetSource(widgetData, html) {
        if (!widgetData) return;
        widgetData.contentBuffer = html;
        widgetSources.set(widgetData, html);
    }

    /**
     * 读取挂件原始源码
     * @param {string|object} widgetIdOrData
     * @returns {string}
     */
    function getWidgetSource(widgetIdOrData) {
        const widgetData = typeof widgetIdOrData === 'string' ? state.widgets.get(widgetIdOrData) : widgetIdOrData;
        if (!widgetData) return '';
        if (widgetSources.has(widgetData)) return widgetSources.get(widgetData);
        return widgetData.contentBuffer || widgetData.contentContainer?.innerHTML || '';
    }

    // ============================================================
    // 挂件创建
    // ============================================================

    /**
     * 创建挂件容器
     * @param {string} widgetId - 挂件唯一标识
     * @param {object} [options] - 位置/尺寸选项
     * @returns {object} widgetData
     */
    function createWidget(widgetId, options = {}) {
        if (removingWidgetIds.has(widgetId)) {
            console.warn(`[Desktop] Widget ${widgetId} is being removed, skipping recreation.`);
            return null;
        }

        if (state.widgets.has(widgetId)) {
            console.log(`[Desktop] Widget ${widgetId} already exists, reusing.`);
            return state.widgets.get(widgetId);
        }

        const widget = document.createElement('div');
        widget.className = 'desktop-widget constructing entering';
        widget.dataset.widgetId = widgetId;

        const width = options.width || 320;
        const height = options.height || 200;

        // 安全视口边界计算（完美防御 100%、125%、150% 等系统 DPI 缩放下的边缘溢出）
        const winW = window.innerWidth || 1200;
        const winH = window.innerHeight || 800;
        const topSafeMargin = (CONSTANTS.TITLE_BAR_HEIGHT || 32) + 12;
        const bottomSafeMargin = 80; // 预留底部 Dock 栏高度，防止遮挡
        const rightSafeMargin = 60; // 预留侧栏展开安全距离

        const maxX = Math.max(50, winW - width - rightSafeMargin);
        const maxY = Math.max(topSafeMargin, winH - height - bottomSafeMargin);

        let finalX = options.x;
        let finalY = options.y;

        // 若调用方未显式传入坐标（例如在线多挂件流式直推），启动智能多列网格/瀑布流布局算法
        if (typeof finalX !== 'number' || typeof finalY !== 'number') {
            const existingCount = state.widgets ? state.widgets.size : 0;
            const cardGapX = 24;
            const cardGapY = 24;
            const startX = 60;
            const startY = topSafeMargin + 10;

            // 计算一行最多可容纳的完整列数（基于当前可用逻辑视口，扣除右侧侧栏 80px）
            const usableWidth = Math.max(width, winW - startX - 80);
            const cols = Math.max(1, Math.floor(usableWidth / (width + cardGapX)));

            const colIndex = existingCount % cols;
            const rowIndex = Math.floor(existingCount / cols) % 3; // 最多排 3 行避免遮挡底部 Dock

            finalX = startX + colIndex * (width + cardGapX);
            finalY = startY + rowIndex * (height + cardGapY);
        }

        // 严格安全钳制在当前有效可视区域内（保证不飞出外框，不盖住 Dock）
        finalX = Math.max(20, Math.min(maxX, finalX));
        finalY = Math.max(topSafeMargin, Math.min(maxY, finalY));

        widget.style.left = `${Math.round(finalX)}px`;
        widget.style.top = `${Math.round(finalY)}px`;
        widget.style.width = `${width}px`;
        widget.style.height = `${height}px`;

        // 分配z-index
        const z = zIndex.allocate();
        widget.style.zIndex = z;

        // 抓手带
        const grip = document.createElement('div');
        grip.className = 'desktop-widget-grip';
        widget.appendChild(grip);

        // 关闭按钮
        const closeBtn = document.createElement('button');
        closeBtn.className = 'desktop-widget-close-btn';
        closeBtn.innerHTML = '✕';
        closeBtn.title = '关闭挂件';
        closeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            // 锁定状态下禁止关闭挂件
            if (state.desktopLocked) return;
            removeWidget(widgetId);
        });
        widget.appendChild(closeBtn);

        // 内容区（Shadow DOM）
        const contentWrapper = document.createElement('div');
        contentWrapper.className = 'desktop-widget-content';

        const shadowRoot = contentWrapper.attachShadow({ mode: 'open' });

        const shadowStyle = document.createElement('style');
        shadowStyle.textContent = `
            :host {
                display: block;
                width: 100%;
                height: 100%;
                overflow: auto;
            }
            * { box-sizing: border-box; }
            ::-webkit-scrollbar { width: 4px; }
            ::-webkit-scrollbar-track { background: transparent; }
            ::-webkit-scrollbar-thumb { background: rgba(128,128,128,0.3); border-radius: 2px; }
        `;
        shadowRoot.appendChild(shadowStyle);

        const contentContainer = document.createElement('div');
        contentContainer.className = 'widget-inner-content';
        shadowRoot.appendChild(contentContainer);

        widget.appendChild(contentWrapper);
        // 关键防护：确保 canvas 容器存在（防止在 DOMContentLoaded 之前收到早产消息时 domRefs.canvas 仍为 null）
        const canvasEl = domRefs.canvas || document.getElementById('desktop-canvas');
        if (canvasEl) {
            canvasEl.appendChild(widget);
        } else {
            console.error('[Desktop] Critical: #desktop-canvas element not found in DOM!');
        }

        // 进入动画
        widget.addEventListener('animationend', () => {
            widget.classList.remove('entering');
        }, { once: true });

        // 拖拽
        drag.setup(widget, grip);

        // 右键菜单
        widget.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (window.VCPDesktop.contextMenu) {
                window.VCPDesktop.contextMenu.show(e.clientX, e.clientY, widgetId);
            }
        });

        // 点击提升层级（锁定状态下不改变层级）
        widget.addEventListener('mousedown', () => {
            if (state.desktopLocked) return;
            zIndex.bringToFront(widgetId);
        });

        const widgetData = {
            element: widget,
            shadowRoot: shadowRoot,
            contentContainer: contentContainer,
            contentBuffer: '',
            isConstructing: true,
            zIndex: z,
            savedName: null,
            savedId: null,
            trustedHost: options.trustedHost === true,
            strictSandbox: options.trustedHost !== true,
            _sandboxFrame: null,
            _sandboxToken: null,
            _resizeObserver: null,
            _clock: null,
            _scope: null,
            _declarativeInstance: null,
            _declarativeSpec: null,
            _dormancyMode: 'limit-only',
            _dormant: false,
            _inFlightCount: 0,
            _openedAt: Date.now(),
            _lastShownAt: Date.now(),
            _hiddenSince: null,
            _windowListeners: [],
            _pixiApps: [],
        };

        // 监听 Shadow DOM 内容变化，自动调整尺寸
        // 这确保异步脚本（如天气数据加载）修改内容后挂件能自动适配
        setupContentObserver(widgetData);

        state.widgets.set(widgetId, widgetData);
        console.log(`[Desktop] Widget created: ${widgetId}`);
        return widgetData;
    }

    // ============================================================
    // 挂件内容管理
    // ============================================================

    /**
     * 设置挂件的完整内容
     * @param {string} widgetId
     * @param {string} fullContent - HTML 内容
     */
    function appendWidgetContent(widgetId, fullContent) {
        if (removingWidgetIds.has(widgetId)) {
            console.warn(`[Desktop] Widget ${widgetId} is being removed, skipping content append.`);
            return;
        }

        let widgetData = state.widgets.get(widgetId);
        if (!widgetData) {
            // 并发情况下，如果 createWidget 还没来得及把 widget 放入 state.widgets，
            // 这里可能会重复创建。虽然 createWidget 内部有检查，但为了保险，
            // 我们在这里也做一次检查，或者确保 createWidget 是同步完成 state 写入的。
            widgetData = createWidget(widgetId, {
                x: 100 + Math.random() * 200,
                y: 100 + Math.random() * 200,
            });
            if (!widgetData) return;
        }

        // 如果内容没有变化，跳过重复渲染，减少并发时的 DOM 压力
        if (getWidgetSource(widgetData) === fullContent) return;

        setWidgetSource(widgetData, fullContent);
        if (extractDeclarativeSpec(fullContent) || looksLikeStreamingDeclarativeJson(fullContent)) {
            widgetData.contentContainer.innerHTML = '<div class="vcp-decl-booting" style="padding:14px;font-size:12.5px;opacity:0.75;">正在装配声明式组件…</div>';
            return;
        }
        if (!widgetData.trustedHost) {
            if (window.DOMPurify?.isSupported && typeof window.DOMPurify.sanitize === 'function') {
                widgetData.contentContainer.innerHTML = window.DOMPurify.sanitize(fullContent, { FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'meta', 'link', 'base', 'form'], FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onmouseenter', 'onfocus', 'onblur', 'onchange', 'onsubmit', 'oninput', 'onanimationstart', 'ontoggle'] });
                processInlineStyles(widgetData); autoResizeWidget(widgetData);
            } else widgetData.contentContainer.textContent = '正在准备安全沙箱容器…';
            return;
        }
        widgetData.contentContainer.innerHTML = fullContent;
        processInlineStyles(widgetData);
        autoResizeWidget(widgetData);
    }

    /**
     * 流式替换挂件中指定元素的内容
     * @param {string} targetSelector - CSS 选择器
     * @param {string} newContent - 新 HTML 内容
     * @returns {boolean} 是否找到并替换
     */
    function replaceInWidgets(targetSelector, newContent, scopeWidgetId) {
        // 可选 scopeWidgetId：只在指定挂件内替换；未指定时沿用“替换第一个命中”，多命中时告警
        let found = false;
        const hits = [];
        for (const [widgetId, widgetData] of state.widgets) {
            if (scopeWidgetId && widgetId !== scopeWidgetId) continue;
            if (widgetData._sandboxFrame?.contentWindow && widgetData._sandboxToken) {
                if (!scopeWidgetId) {
                    const s = getWidgetSource(widgetData);
                    if (!s || (typeof DOMParser === 'function' && !(() => { try { return Boolean(new DOMParser().parseFromString(s, 'text/html').querySelector(targetSelector)); } catch { return false; } })())) continue;
                }
                hits.push(widgetId);
                if (!found) { widgetData._sandboxFrame.contentWindow.postMessage({ __vcpHostCmd: 'replace', token: widgetData._sandboxToken, selector: targetSelector, html: newContent }, '*'); found = true; }
                continue;
            }
            const targetEl = widgetData.contentContainer.querySelector(targetSelector);
            if (!targetEl) continue;
            hits.push(widgetId);
            if (!found) {
                targetEl.innerHTML = newContent;
                found = true;
                autoResizeWidget(widgetData);
                console.log(`[Desktop] Replaced content in widget ${widgetId}, selector: ${targetSelector}`);
            }
        }
        if (hits.length > 1) {
            console.warn(`[Desktop] Selector "${targetSelector}" matched ${hits.length} widgets; only ${hits[0]} was updated. Others: ${hits.slice(1).join(', ')}`);
        }
        if (!found) {
            console.warn(`[Desktop] Target not found in any widget: ${targetSelector}`);
        }
        return found;
    }

    // ============================================================
    // 挂件渲染完成
    // ============================================================

    /**
     * 完成挂件渲染
     * @param {string} widgetId
     */
    function finalizeWidget(widgetId) {
        if (removingWidgetIds.has(widgetId)) return;

        const widgetData = state.widgets.get(widgetId);
        if (!widgetData) return;

        widgetData.isConstructing = false;
        widgetData.element.classList.remove('constructing');

        processInlineScripts(widgetData);

        console.log(`[Desktop] Widget finalized: ${widgetId}`);
    }

    // ============================================================
    // 挂件删除
    // ============================================================

    /**
     * 回收挂件沙箱登记的运行时资源：定时器、window 与 document 监听、Pixi 实例。
     * removeWidget 与收藏刷新共用。刷新时容器元素保留，必须显式清掉挂在内容容器上的 document 监听。
     * @param {object} widgetData
     * @param {{keepObserver?: boolean}} [opts] keepObserver=true 时保留尺寸观察器（刷新场景）
     */
    function disposeWidgetRuntime(widgetData, { keepObserver = false } = {}) {
        if (!widgetData) return;
        const widgetId = widgetData.element?.dataset?.widgetId || '';

        if (!keepObserver && widgetData._resizeObserver) {
            widgetData._resizeObserver.disconnect();
            widgetData._cancelResize?.();
            widgetData._resizeObserver = null;
        }

        window.VCPDesktop.visibilityFreezer?.forget?.(widgetData);
        try { widgetData._declarativeInstance?.dispose?.(); } catch (e) { console.warn('[Desktop] Declarative dispose error:', e); }
        widgetData._declarativeInstance = null;
        if (widgetData._sandboxFrame) { try { widgetData._sandboxFrame.remove(); } catch { /* ignore */ } widgetData._sandboxFrame = null; widgetData._sandboxToken = null; }
        if (widgetData._scope) { try { widgetData._scope.dispose('widget-runtime-disposed'); } catch { /* ignore */ } widgetData._scope = null; }
        widgetData._inFlightCount = 0;
        widgetData._clock?.dispose();
        widgetData._clock = null;
        window.VCPDesktop.performanceManager?.widgetStats?.delete(widgetId);
        if (widgetData._windowListeners) {
            widgetData._windowListeners.forEach(l => window.removeEventListener(l.type, l.listener, l.options));
            widgetData._windowListeners = [];
        }
        if (widgetData._docListeners) {
            const root = widgetData.contentContainer;
            if (root) {
                widgetData._docListeners.forEach(l => root.removeEventListener(l.type, l.listener, l.options));
            }
            widgetData._docListeners = [];
        }

        // 释放 Pixi.js Application 实例与 WebGL 上下文，防止显存与 Ticker 泄露
        if (widgetData._pixiApps && widgetData._pixiApps.length > 0) {
            widgetData._pixiApps.forEach(app => {
                try {
                    if (app && !app._destroyed) {
                        if (typeof app.stop === 'function') app.stop();
                        if (typeof app.destroy === 'function') {
                            app.destroy(true, { children: true, texture: true, textureSource: true });
                        }
                    }
                } catch (e) {
                    console.warn(`[Desktop] Failed to clean up Pixi app for widget ${widgetId}:`, e);
                }
            });
            widgetData._pixiApps = [];
        }
    }
    /**
     * 移除挂件（带退出动画）
     * @param {string} widgetId
     */
    function removeWidget(widgetId) {
        if (removingWidgetIds.has(widgetId)) return;

        const widgetData = state.widgets.get(widgetId);
        if (!widgetData) return;
        removingWidgetIds.add(widgetId);
        widgetData.isRemoving = true;

        // 断开观察器，回收沙箱登记的定时器、监听与 Pixi 实例
        disposeWidgetRuntime(widgetData);

        state.widgets.delete(widgetId);

        let finalized = false;
        let fallbackTimerId = null;
        const widgetElement = widgetData.element;

        const finalizeRemove = (reason) => {
            if (finalized) return;
            finalized = true;

            if (fallbackTimerId) {
                clearTimeout(fallbackTimerId);
                fallbackTimerId = null;
            }

            widgetElement.removeEventListener('animationend', onAnimationEnd);
            widgetElement.remove();
            removingWidgetIds.delete(widgetId);
            console.log(`[Desktop] Widget removed: ${widgetId} (${reason})`);
        };

        const onAnimationEnd = (event) => {
            if (event.target !== widgetElement) return;
            if (event.animationName && event.animationName !== 'desktop-widget-remove') return;
            finalizeRemove('animationend');
        };

        widgetElement.classList.remove('entering');
        widgetElement.classList.add('removing');
        widgetElement.addEventListener('animationend', onAnimationEnd);
        fallbackTimerId = setTimeout(() => finalizeRemove('timeout'), REMOVE_FALLBACK_MS);
    }

    /**
     * 清除所有挂件
     */
    function clearAllWidgets() {
        Array.from(state.widgets.keys()).forEach((id) => removeWidget(id));
    }

    // ============================================================
    // 自动尺寸调整
    // ============================================================

    /**
     * 自动调整挂件尺寸以适配内容
     * @param {object} widgetData
     */
    function autoResizeWidget(widgetData) {
        // 如果挂件标记了固定尺寸，跳过自动调整
        if (widgetData.fixedSize) return;

        const widgetId = widgetData.element?.dataset?.widgetId;
        const currentWidth = parseInt(widgetData.element.style.width) || CONSTANTS.AUTO_RESIZE_MIN_W;

        // --- Pretext 优化：如果内容是纯文本或简单 Markdown，尝试预计算高度 ---
        if (window.pretextBridge && window.pretextBridge.isReady() && widgetData.contentBuffer && widgetId) {
            // 简单剥离 HTML 标签获取文本内容进行快速估算
            const plainText = widgetData.contentBuffer.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
            if (plainText.length > 0) {
                const estimatedHeight = window.pretextBridge.estimateHeight(widgetId, plainText, 'widget', currentWidth);
                // 如果估算高度与当前高度差异极小，可以考虑跳过后续的 DOM 测量以节省性能
                const currentHeight = parseInt(widgetData.element.style.height) || 0;
                if (Math.abs(estimatedHeight - currentHeight) < 2 && !widgetData.isConstructing) {
                    return; // 高度几乎没变且不是初次构造，跳过昂贵的 DOM 测量
                }
            }
        }

        requestAnimationFrame(() => {
            const container = widgetData.contentContainer;
            if (!container) return;

            const origDisplay = container.style.display;
            container.style.display = 'inline-block';
            container.style.width = 'auto';

            const contentWidth = container.scrollWidth;
            const contentHeight = container.scrollHeight;

            container.style.display = origDisplay || '';
            container.style.width = '';

            const maxRatio = CONSTANTS.AUTO_RESIZE_MAX_RATIO;
            const newWidth = Math.min(
                window.innerWidth * maxRatio,
                Math.max(CONSTANTS.AUTO_RESIZE_MIN_W, contentWidth + CONSTANTS.AUTO_RESIZE_PAD_W)
            );
            const newHeight = Math.min(
                window.innerHeight * maxRatio,
                Math.max(CONSTANTS.AUTO_RESIZE_MIN_H, contentHeight + CONSTANTS.AUTO_RESIZE_PAD_H)
            );

            const widget = widgetData.element;
            widget.style.transition = 'width 0.15s ease-out, height 0.15s ease-out';
            widget.style.width = `${newWidth}px`;
            widget.style.height = `${newHeight}px`;

            setTimeout(() => {
                widget.style.transition = '';
            }, 200);
        });
    }

    /**
     * 为挂件设置 MutationObserver，监听内容变化自动调整尺寸
     * 解决异步脚本（如天气数据加载、收藏恢复）修改内容后尺寸不更新的问题
     * @param {object} widgetData
     */
    function setupContentObserver(widgetData) {
        let resizeTimer = null;
        const debouncedResize = () => {
            if (resizeTimer) clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => {
                autoResizeWidget(widgetData);
            }, 150);
        };

        const observer = new MutationObserver((mutations) => {
            // 只在有实质性内容变化时触发
            let hasContentChange = false;
            for (const mutation of mutations) {
                if (mutation.type === 'childList' && (mutation.addedNodes.length > 0 || mutation.removedNodes.length > 0)) {
                    hasContentChange = true;
                    break;
                }
                if (mutation.type === 'characterData') {
                    hasContentChange = true;
                    break;
                }
            }
            if (hasContentChange) {
                debouncedResize();
            }
        });

        observer.observe(widgetData.contentContainer, {
            childList: true,
            subtree: true,
            characterData: true,
        });

        widgetData._resizeObserver = observer;
        widgetData._cancelResize = () => clearTimeout(resizeTimer);
    }

    // ============================================================
    // 内联样式/脚本处理
    // ============================================================

    /**
     * 处理内联 style 标签，提升到 Shadow DOM 根级
     * @param {object} widgetData
     */
    function processInlineStyles(widgetData) {
        const styleElements = widgetData.contentContainer.querySelectorAll('style');
        styleElements.forEach(styleEl => {
            const newStyle = document.createElement('style');
            newStyle.textContent = styleEl.textContent;
            widgetData.shadowRoot.insertBefore(newStyle, widgetData.contentContainer);
            styleEl.remove();
        });
    }

    /**
     * 生成沙箱包裹代码
     * 将用户脚本包裹在一个 IIFE 中，覆盖 document 对象指向 Shadow DOM，
     * 同时暴露 vcpAPI、musicAPI 等安全接口。
     * @param {string} widgetId - 挂件唯一标识
     * @param {string} userCode - 用户脚本源代码
     * @returns {string} 包裹后的代码
     */
    function buildSandboxCode(widgetId, userCode) {
        return `(function(_realDoc, _realWindow) {
                    var _shadowRoot = _realDoc.querySelector('[data-widget-id="${widgetId}"] .desktop-widget-content').shadowRoot;
                    var root = _shadowRoot.querySelector('.widget-inner-content');
                    var widgetId = '${widgetId}';
                    
                    var _widgetData = null;
                    if (_realWindow.VCPDesktop && _realWindow.VCPDesktop.state && _realWindow.VCPDesktop.state.widgets) {
                        _widgetData = _realWindow.VCPDesktop.state.widgets.get('${widgetId}');
                    }

                    var _perf = _realWindow.VCPDesktop ? _realWindow.VCPDesktop.performanceManager : null;
                    var _clock = _widgetData && _widgetData._clock;
                    if (!_clock || _clock.dead) return;
                    var _wrap = function(fn) {
                        return function() {
                            if (_clock.dead) return;
                            if (!_perf || !_perf.active) return fn.apply(this, arguments);
                            var token = _perf.taskStart(widgetId);
                            try {
                                return fn.apply(this, arguments);
                            } finally {
                                _perf.taskEnd(token);
                            }
                        };
                    };

                    // Pixi.js v8 支持：暴露 PIXI 变量，并包装 Application 跟踪生命周期
                    var _createPixiFacade = function() {
                        var realPixi = _realWindow.PIXI;
                        if (!realPixi) return realPixi;
                        var RealApp = realPixi.Application;
                        if (!RealApp) return realPixi;

                        function SandboxedPixiApp() {
                            var app = Reflect.construct(RealApp, arguments, new.target === SandboxedPixiApp ? RealApp : new.target);
                            if (_widgetData) {
                                _widgetData._pixiApps = _widgetData._pixiApps || [];
                                _widgetData._pixiApps.push(app);
                            }
                            return app;
                        }
                        SandboxedPixiApp.prototype = RealApp.prototype;
                        Object.setPrototypeOf(SandboxedPixiApp, RealApp);

                        return new Proxy(realPixi, {
                            get: function(target, prop, receiver) {
                                if (prop === 'Application') return SandboxedPixiApp;
                                return Reflect.get(target, prop, receiver);
                            }
                        });
                    };
                    var PIXI = _createPixiFacade();

                    var setInterval = (fn,d,...args) => _clock.setInterval(_wrap(fn),d,...args);
                    var setTimeout = (fn,d,...args) => _clock.setTimeout(_wrap(fn),d,...args);
                    var clearInterval = _clock.clear, clearTimeout = _clock.clear;
                    var requestAnimationFrame = fn => _clock.requestAnimationFrame(_wrap(function(stamp) {
                        if (_perf && _perf.active) _perf.recordFrame(widgetId);
                        return fn(stamp);
                    }));
                    var cancelAnimationFrame = _clock.clear;
                    var window = new Proxy(_realWindow, {
                        get: function(target, prop) {
                            if (prop === 'addEventListener') {
                                return function(type, listener, options) {
                                    if (_clock.dead) return;
                                    var wrapped = _wrap(listener);
                                    if (_widgetData) _widgetData._windowListeners.push({type, listener: wrapped, options, original: listener});
                                    return _realWindow.addEventListener(type, wrapped, options);
                                };
                            }
                            if (prop === 'removeEventListener') {
                                return function(type, listener, options) {
                                    if (_widgetData) {
                                        var found = _widgetData._windowListeners.find(l => l.type === type && (l.listener === listener || l.original === listener));
                                        if (found) {
                                            _realWindow.removeEventListener(type, found.listener, options);
                                            _widgetData._windowListeners = _widgetData._windowListeners.filter(l => l !== found);
                                            return;
                                        }
                                    }
                                    return _realWindow.removeEventListener(type, listener, options);
                                };
                            }
                            if (prop === 'setInterval') return setInterval;
                            if (prop === 'clearInterval') return clearInterval;
                            if (prop === 'setTimeout') return setTimeout;
                            if (prop === 'clearTimeout') return clearTimeout;
                            if (prop === 'PIXI') return PIXI;
                            
                            if (prop === 'requestAnimationFrame') return requestAnimationFrame;
                            if (prop === 'cancelAnimationFrame') return cancelAnimationFrame;
                            
                            var val = target[prop];
                            return typeof val === 'function' ? val.bind(target) : val;
                        }
                    });
                    
                    var document = {
                        querySelector: function(sel) { return root.querySelector(sel) || _shadowRoot.querySelector(sel); },
                        querySelectorAll: function(sel) { return root.querySelectorAll(sel); },
                        getElementById: function(id) { return root.querySelector('#' + id); },
                        createElement: _realDoc.createElement.bind(_realDoc),
                        createTextNode: _realDoc.createTextNode.bind(_realDoc),
                        createElementNS: _realDoc.createElementNS.bind(_realDoc),
                        createRange: _realDoc.createRange.bind(_realDoc),
                        createComment: _realDoc.createComment.bind(_realDoc),
                        createDocumentFragment: _realDoc.createDocumentFragment.bind(_realDoc),
                        addEventListener: function(type, fn, opts) {
                            if (_clock.dead) return;
                            var wrapped = _wrap(fn);
                            if (_widgetData) _widgetData._docListeners = _widgetData._docListeners || [];
                            if (_widgetData) _widgetData._docListeners.push({type, listener: wrapped, options: opts, original: fn});
                            root.addEventListener(type, wrapped, opts);
                        },
                        removeEventListener: function(type, fn, opts) {
                            if (_widgetData && _widgetData._docListeners) {
                                var found = _widgetData._docListeners.find(l => l.type === type && (l.listener === fn || l.original === fn));
                                if (found) {
                                    root.removeEventListener(type, found.listener, opts);
                                    _widgetData._docListeners = _widgetData._docListeners.filter(l => l !== found);
                                    return;
                                }
                            }
                            root.removeEventListener(type, fn, opts);
                        },
                        body: root,
                        head: _realDoc.head,
                        documentElement: root,
                    };
                    
                    var vcpAPI = window.__vcpCreateWidgetApi ? window.__vcpCreateWidgetApi('${widgetId}') : {
                        fetch: function(endpoint, opts) { return window.__vcpProxyFetch(endpoint, opts); },
                        post: function(messages, opts) { return window.__vcpProxyPost(messages, opts); },
                        weather: function() { return window.__vcpProxyFetch('/admin_api/weather'); },
                    };
                    
                    var widgetFS = {
                        saveFile: function(fileName, content, encoding) {
                            var _savedId = null;
                            try {
                                var _wEl = _realDoc.querySelector('[data-widget-id="${widgetId}"]');
                                if (_wEl) {
                                    var _wd = window.VCPDesktop.state.widgets.get('${widgetId}');
                                    if (_wd) _savedId = _wd.savedId;
                                }
                            } catch(e) {}
                            if (!_savedId) return Promise.reject('Widget not saved yet. Save it first via favorites.');
                            return _musicBridge ? _musicBridge.desktopSaveWidgetFile({
                                widgetId: _savedId,
                                fileName: fileName,
                                content: content,
                                encoding: encoding || 'utf-8'
                            }) : Promise.reject('desktop bridge not available');
                        },
                        loadFile: function(fileName) {
                            var _savedId = null;
                            try {
                                var _wd = window.VCPDesktop.state.widgets.get('${widgetId}');
                                if (_wd) _savedId = _wd.savedId;
                            } catch(e) {}
                            if (!_savedId) return Promise.reject('Widget not saved yet.');
                            return _musicBridge ? _musicBridge.desktopLoadWidgetFile({
                                widgetId: _savedId,
                                fileName: fileName
                            }) : Promise.reject('desktop bridge not available');
                        },
                        listFiles: function() {
                            var _savedId = null;
                            try {
                                var _wd = window.VCPDesktop.state.widgets.get('${widgetId}');
                                if (_wd) _savedId = _wd.savedId;
                            } catch(e) {}
                            if (!_savedId) return Promise.reject('Widget not saved yet.');
                            return _musicBridge ? _musicBridge.desktopListWidgetFiles(_savedId) : Promise.reject('desktop bridge not available');
                        },
                    };
                    
                    var _musicBridge = window.desktopAPI || window.electronAPI;
                    var musicAPI = {
                        play: function() { return _musicBridge && _musicBridge.musicPlay ? _musicBridge.musicPlay() : Promise.reject('music bridge not available'); },
                        pause: function() { return _musicBridge && _musicBridge.musicPause ? _musicBridge.musicPause() : Promise.reject('music bridge not available'); },
                        getState: function() {
                            if (!_musicBridge || !_musicBridge.getMusicState) return Promise.reject('music bridge not available');
                            return _musicBridge.getMusicState().then(function(r) {
                                var s = r && typeof r.state === 'object' && r.state ? r.state : r;
                                if (!s || typeof s !== 'object') return s;
                                // VMusic /state uses current_time; widgets expect seconds aliases.
                                var pos = s.current_time ?? s.position_secs ?? s.position;
                                var dur = s.duration ?? s.duration_secs;
                                if (pos == null && dur == null) return s;
                                return { ...s, current_time: pos, position_secs: pos, position: pos,
                                    duration: dur, duration_secs: dur };
                            });
                        },
                        setVolume: function(v) { return _musicBridge && _musicBridge.setMusicVolume ? _musicBridge.setMusicVolume(v) : Promise.reject('music bridge not available'); },
                        seek: function(pos) { return _musicBridge && _musicBridge.seekMusic ? _musicBridge.seekMusic(pos) : Promise.reject('music bridge not available'); },
                        send: function(channel, data) {
                            if (channel === 'music-remote-command' && _musicBridge && _musicBridge.sendMusicRemoteCommand) {
                                _musicBridge.sendMusicRemoteCommand(data);
                            }
                        },
                    };
                    
                    ${userCode}
                })(window.document, window);`;
    }

    /**
     * 处理内联 & 外部 script 标签，注入 Shadow DOM 安全沙箱
     *
     * 内联脚本：直接包裹在沙箱 IIFE 中执行。
     * 外部脚本（src）：
     *   - 本地/同源 JS：通过 fetch 获取代码内容，然后沙箱包裹执行
     *   - CDN/跨域 JS（如第三方库）：保持原样加载（无法 fetch 跨域代码）
     *
     * 这使得 AI 可以在 widget 文件夹中创建多个 JS 文件，
     * HTML 通过 <script src="app.js"> 引用，所有 JS 都在沙箱内执行。
     *
     * @param {object} widgetData
     */
    function resolveScopedAssetName(widgetData, rawUrl, extRe) {
        const savedId = widgetData?.savedId;
        if (!savedId || typeof rawUrl !== 'string') return null;
        const clean = rawUrl.trim().split(/[?#]/)[0];
        let rel = _isRelativeUrl(clean) ? clean.replace(/^(?:\.\/)+/, '') : '';
        if (!rel && /^file:\/\//i.test(clean)) {
            try {
                const p = decodeURIComponent(new URL(clean).pathname).replace(/\\/g, '/'), m = `/DesktopWidgets/${savedId}/`, i = p.lastIndexOf(m);
                if (i >= 0) rel = p.slice(i + m.length);
            } catch { return null; }
        }
        return (!rel || rel.includes('..') || /[\\/]/.test(rel) || !extRe.test(rel)) ? null : rel;
    }

    async function prepareIframeUserHtml(widgetData, rawHtml) {
        const bridge = window.desktopAPI || window.electronAPI, readAnimLib = bridge?.readDocumentAnimationLibrary, preloadLibs = [];
        const loadScoped = async (url, extRe) => {
            const f = resolveScopedAssetName(widgetData, url, extRe), r = (f && bridge?.desktopLoadWidgetFile) ? await bridge.desktopLoadWidgetFile({ widgetId: widgetData.savedId, fileName: f }).catch(() => null) : null;
            return (r?.success && (!r.encoding || r.encoding === 'utf-8') && typeof r.content === 'string') ? r.content : null;
        };
        let workingHtml = String(rawHtml || '');
        if (typeof DOMParser === 'function') {
            try {
                const doc = new DOMParser().parseFromString(workingHtml, 'text/html');
                doc.querySelectorAll('meta[name="vcp-sandbox"],meta[http-equiv="Content-Security-Policy" i]').forEach(n => n.remove());
                for (const link of [...doc.querySelectorAll('link[rel="stylesheet" i][href]')]) {
                    const href = (link.getAttribute('href') || '').trim(), css = await loadScoped(href, /\.css$/i);
                    if (css !== null) { const st = doc.createElement('style'); st.textContent = css.replace(/<\/style/gi, '<\\/style'); link.replaceWith(st); }
                    else if (/^file:\/\//i.test(href) || _isRelativeUrl(href)) link.remove();
                }
                for (const sNode of [...doc.querySelectorAll('script[src]')]) {
                    const rawSrc = (sNode.getAttribute('src') || '').trim();
                    const libKey = /pixi/i.test(rawSrc) ? 'pixi' : (/three/i.test(rawSrc) ? 'three' : (/anime/i.test(rawSrc) ? 'anime' : ''));
                    if (libKey && typeof readAnimLib === 'function') { const lib = readAnimLib(libKey); if (lib) { preloadLibs.push(lib); sNode.remove(); continue; } }
                    const js = await loadScoped(rawSrc, /\.js$/i);
                    if (js !== null) { const el = doc.createElement('script'); el.textContent = js.replace(/<\/script/gi, '<\\/script'); sNode.replaceWith(el); }
                    else if (/^file:\/\//i.test(rawSrc) || _isRelativeUrl(rawSrc)) sNode.remove();
                }
                for (const sNode of doc.querySelectorAll('script:not([src])')) if (/<\/script/i.test(sNode.textContent)) sNode.textContent = sNode.textContent.replace(/<\/script/gi, '<\\/script');
                workingHtml = doc.documentElement ? `<!DOCTYPE html>${doc.documentElement.outerHTML}` : workingHtml;
            } catch { /* fallback */ }
        }
        if (typeof readAnimLib === 'function') {
            for (const [re, key, sym] of [[/\bPIXI\b/, 'pixi', 'PIXI'], [/\bTHREE\b/, 'three', 'THREE'], [/\banime\b/, 'anime', 'anime']]) {
                if (re.test(workingHtml) && !preloadLibs.some(c => c.includes(sym))) { const lib = readAnimLib(key); if (lib) preloadLibs.push(lib); }
            }
        }
        return { workingHtml, libTags: preloadLibs.map(code => `<script>${code.replace(/<\/script/gi, '<\\/script')}<\/script>`).join('\n') };
    }

    function mountStrictIframeSandbox(widgetData, widgetId, rawHtml) {
        const scope = ensureWidgetScope(widgetData, widgetId), scopedApi = createWidgetVcpApi(widgetId), hostBridge = window.desktopAPI || window.electronAPI;
        const secretToken = `vcp_sbx_${widgetId}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`, iframe = document.createElement('iframe');
        iframe.setAttribute('sandbox', 'allow-scripts'); iframe.setAttribute('referrerpolicy', 'no-referrer');
        iframe.className = 'vcp-strict-sandbox-frame'; iframe.style.cssText = 'width:100%;height:100%;min-height:140px;border:0;display:block;background:transparent;';
        widgetData._sandboxFrame = iframe; widgetData._sandboxToken = secretToken;
        const clockSrc = window.VCPDesktop.residency.createClock.toString();
        const bridgeScript = `<script>(function(){
  const TOKEN=${JSON.stringify(secretToken)},clock=(${clockSrc})(window);
  window.setTimeout=clock.setTimeout;window.setInterval=clock.setInterval;window.clearTimeout=clock.clear;window.clearInterval=clock.clear;window.requestAnimationFrame=clock.requestAnimationFrame;window.cancelAnimationFrame=clock.clear;
  let seq=0;const pending=new Map(),streams=new Map();
  const reportSize=()=>{const b=document.body;if(b)parent.postMessage({__vcpStrictSize:true,token:TOKEN,width:b.scrollWidth,height:Math.ceil(b.getBoundingClientRect().height||b.scrollHeight)},'*');};
  window.addEventListener('message',(e)=>{
    const d=e.data;if(!d)return;
    if(d.__vcpStrictStream&&streams.has(d.id)){try{streams.get(d.id)(d.packet);}catch{}return;}
    if(d.__vcpStrictReply&&pending.has(d.id)){const p=pending.get(d.id);pending.delete(d.id);streams.delete(d.id);return d.ok?p.resolve(d.result):p.reject(new Error(d.error||'Sandbox RPC failed'));}
    if(d.token!==TOKEN)return;
    if(d.__vcpHostCmd==='clock'){clock.limit(Boolean(d.limited));clock.pause(Boolean(d.paused));try{document.getAnimations?.().forEach(a=>d.paused?a.pause():a.play());}catch{}}
    else if(d.__vcpHostCmd==='replace'&&typeof d.selector==='string'){const el=document.querySelector(d.selector);if(el){el.innerHTML=String(d.html??'');reportSize();}}
  });
  const rpc=(ns,method,args,onStream)=>new Promise((resolve,reject)=>{const id='rpc_'+(++seq);pending.set(id,{resolve,reject});if(typeof onStream==='function')streams.set(id,onStream);parent.postMessage({__vcpStrictRpc:true,token:TOKEN,id,ns,method,args},'*');});
  const cdsFn=(p,o)=>rpc('vcp','cds',[p,o]);cdsFn.topics=(o)=>rpc('vcp','cds',[{op:'topics'},o]);cdsFn.messages=(p,o)=>rpc('vcp','cds',[{...(p||{}),op:'messages'},o]);cdsFn.bookmarks=(p,o)=>rpc('vcp','cds',[{...(p||{}),op:'bookmarks'},o]);
  cdsFn.memories=(a,b)=>rpc('vcp','cds',[(typeof a==='string'&&typeof b==='string')?{op:'memories',maid:a,query:b}:{...(a||{}),op:'memories'},typeof b==='object'?b:undefined]);
  window.vcpAPI=Object.freeze({fetch:(ep,o)=>rpc('vcp','fetch',[ep,o]),post:(m,o)=>rpc('vcp','post',[m,o]),weather:(o)=>rpc('vcp','weather',[o]),tool:(n,a,o)=>rpc('vcp','tool',[n,a,o]),schema:(n,o)=>rpc('vcp','schema',[n,o]),records:(q,o)=>rpc('vcp','records',[q,o]),cds:cdsFn,workflow:(w,i,o)=>rpc('vcp','workflow',[w,i,o?{pinnedSteps:o.pinnedSteps,maid:o.maid,__streamEvents:typeof o.onEvent==='function'}:undefined],o?.onEvent)});
  window.musicAPI=Object.freeze({play:()=>rpc('music','play',[]),pause:()=>rpc('music','pause',[]),getState:()=>rpc('music','getState',[]),setVolume:(v)=>rpc('music','setVolume',[v]),seek:(p)=>rpc('music','seek',[p]),send:(c,m)=>rpc('music','send',[c,m])});
  window.widgetFS=Object.freeze({saveFile:(n,c,e)=>rpc('fs','saveFile',[n,c,e]),loadFile:(n)=>rpc('fs','loadFile',[n]),listFiles:()=>rpc('fs','listFiles',[])});
  window.addEventListener('load',reportSize);if(typeof ResizeObserver==='function')window.addEventListener('DOMContentLoaded',()=>{if(document.body)new ResizeObserver(reportSize).observe(document.body);});
})();<\/script>`;

        const allowedVcp = new Set(['fetch', 'post', 'weather', 'tool', 'workflow', 'schema', 'records', 'cds']);
        const musicOps = {
            play: () => hostBridge?.musicPlay?.(), pause: () => hostBridge?.musicPause?.(),
            setVolume: (v) => hostBridge?.setMusicVolume?.(v), seek: (p) => hostBridge?.seekMusic?.(p),
            send: (ch, m) => { if (ch !== 'music-remote-command') throw new Error('Unsupported channel'); hostBridge?.sendMusicRemoteCommand?.(m); return { ok: true }; },
            getState: async () => { const r = await hostBridge?.getMusicState?.(), s = r?.state && typeof r.state === 'object' ? r.state : r, pos = s?.current_time ?? s?.position_secs ?? s?.position, dur = s?.duration ?? s?.duration_secs; return (s && typeof s === 'object' && (pos != null || dur != null)) ? { ...s, current_time: pos, position_secs: pos, position: pos, duration: dur, duration_secs: dur } : s; },
        };
        const fsOps = {
            saveFile: (n, c, e) => hostBridge.desktopSaveWidgetFile({ widgetId: widgetData.savedId, fileName: n, content: c, encoding: e || 'utf-8' }),
            loadFile: (n) => hostBridge.desktopLoadWidgetFile({ widgetId: widgetData.savedId, fileName: n }),
            listFiles: () => hostBridge.desktopListWidgetFiles(widgetData.savedId),
        };
        const onMessage = async (event) => {
            if (event.source !== iframe.contentWindow || !event.data || event.data.token !== secretToken) return;
            const d = event.data;
            if (d.__vcpStrictSize === true && !widgetData.fixedSize) {
                if (typeof d.height === 'number' && Number.isFinite(d.height) && d.height > 20) iframe.style.height = `${Math.min(2400, Math.max(80, d.height))}px`;
                return;
            }
            if (d.__vcpStrictRpc !== true) return;
            try {
                const args = Array.isArray(d.args) ? d.args.map(a => (a !== null && typeof a === 'object' ? JSON.parse(JSON.stringify(a)) : a)) : [];
                let result;
                if (d.ns === 'vcp' && allowedVcp.has(d.method)) {
                    if (d.method === 'workflow' && args[2]?.__streamEvents) {
                        const opts = { ...args[2], onEvent: (packet) => iframe.contentWindow?.postMessage({ __vcpStrictStream: true, id: d.id, packet }, '*') };
                        delete opts.__streamEvents; result = await scopedApi.workflow(args[0], args[1], opts);
                    } else result = await scopedApi[d.method](...args);
                } else if (d.ns === 'music' && Object.hasOwn(musicOps, d.method)) result = await musicOps[d.method](...args);
                else if (d.ns === 'fs' && Object.hasOwn(fsOps, d.method)) { if (!widgetData.savedId) throw new Error('Widget not saved yet.'); result = await fsOps[d.method](...args); }
                else throw new Error(`Unsupported RPC ${d.ns}.${d.method}`);
                iframe.contentWindow?.postMessage({ __vcpStrictReply: true, id: d.id, ok: true, result }, '*');
            } catch (err) { iframe.contentWindow?.postMessage({ __vcpStrictReply: true, id: d.id, ok: false, error: err?.message || String(err) }, '*'); }
        };

        if (scope?.listen) scope.listen(window, 'message', onMessage, undefined, 'strict-sandbox-rpc');
        else { window.addEventListener('message', onMessage); (widgetData._windowListeners ||= []).push({ type: 'message', listener: onMessage }); }
        widgetData.contentContainer.innerHTML = ''; widgetData.contentContainer.appendChild(iframe);
        const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob: file: https: http:; media-src data: blob: file: https: http:; font-src data: https: http:; connect-src 'none'; form-action 'none'; base-uri 'none'">`;
        const baseStyle = '<style data-vcp-sandbox-base="1">:root{color-scheme:dark;}body{margin:0;color:#e2e8f0;font-family:system-ui,-apple-system,sans-serif;}</style>';
        void prepareIframeUserHtml(widgetData, rawHtml).then(({ workingHtml, libTags }) => {
            if (widgetData._sandboxFrame !== iframe) return;
            const headInsert = `<meta charset="utf-8">${cspMeta}${baseStyle}${bridgeScript}${libTags}`;
            iframe.srcdoc = /<head[\s>]/i.test(workingHtml) ? workingHtml.replace(/<head([^>]*)>/i, (_m, attrs) => `<head${attrs}>${headInsert}`) : `<!DOCTYPE html><html><head>${headInsert}</head><body>${workingHtml}</body></html>`;
        });
    }

    function processInlineScripts(widgetData) {
        const widgetId = widgetData.element.dataset.widgetId;
        const clock = widgetData._clock ||= window.VCPDesktop.residency.createClock(window);
        ensureWidgetScope(widgetData, widgetId);
        const rawSource = getWidgetSource(widgetData), declSpec = extractDeclarativeSpec(rawSource);
        if (declSpec) {
            widgetData._declarativeSpec = declSpec; widgetData._dormancyMode = declSpec.dormancy || 'detach'; widgetData._dormant = false;
            const mountNow = () => { if (!widgetData.isRemoving && state.widgets.has(widgetId) && window.VCPDesktop?.declarativeWidget?.mount) widgetData._declarativeInstance = window.VCPDesktop.declarativeWidget.mount(widgetData, declSpec, createWidgetVcpApi(widgetId)); };
            if (window.VCPDesktop?.declarativeWidget?.mount) mountNow(); else window.addEventListener('vcp-declarative-widget-ready', mountNow, { once: true });
            window.VCPDesktop.visibilityFreezer?.track?.(widgetData);
            return;
        }
        if (!widgetData.trustedHost) { mountStrictIframeSandbox(widgetData, widgetId, rawSource); window.VCPDesktop.visibilityFreezer?.track?.(widgetData); return; }
        window.VCPDesktop.visibilityFreezer?.track?.(widgetData);
        const scriptElements = widgetData.contentContainer.querySelectorAll('script');

        scriptElements.forEach(oldScript => {
            const rawSrc = oldScript.getAttribute('src');
            if (rawSrc) {
                // 外部脚本：相对路径优先按挂件自己的目录解析，其余沿用浏览器解析结果
                let scriptUrl = oldScript.src;
                if (widgetData.savedDirUrl && _isRelativeUrl(rawSrc)) {
                    try {
                        scriptUrl = new URL(rawSrc, widgetData.savedDirUrl.replace(/\/?$/, '/')).href;
                    } catch (e) { /* 保持浏览器解析结果 */ }
                }

                // 若为已全局注入的核心库（如 Pixi、Three、Anime 等），直接跳过冗余加载
                if (/(?:pixi(?:\.min)?\.js|pixi-unsafe-eval|three(?:\.min)?\.js|anime(?:\.min)?\.js)/i.test(scriptUrl) && _hasPreloadedCoreLibrary(scriptUrl)) {
                    console.log(`[Desktop] Preloaded core library detected, skipping script tag: ${scriptUrl}`);
                    oldScript.remove();
                    return;
                }

                const isLocalOrSameOrigin = _isLocalScript(scriptUrl);

                if (isLocalOrSameOrigin) {
                    // 本地/同源脚本：fetch 代码内容，沙箱包裹执行
                    // 先移除原 script 标签（防止浏览器自动执行）
                    const placeholder = document.createComment(`[VCPdesktop] Loading external script: ${scriptUrl}`);
                    oldScript.replaceWith(placeholder);

                    fetch(scriptUrl)
                        .then(response => {
                            if (!response.ok) {
                                throw new Error(`HTTP ${response.status}: ${scriptUrl}`);
                            }
                            return response.text();
                        })
                        .then(code => {
                            // 挂件已刷新或移除时占位符已脱离，旧脚本不再执行
                            if (clock.dead || !placeholder.isConnected) return;
                            const newScript = document.createElement('script');
                            newScript.textContent = buildSandboxCode(widgetId, code);
                            placeholder.parentNode.insertBefore(newScript, placeholder.nextSibling);
                            console.log(`[Desktop] External script loaded & sandboxed: ${scriptUrl}`);
                        })
                        .catch(err => {
                            // 拿不到源码就不执行，避免以未沙箱方式加载
                            console.error(`[Desktop] Failed to fetch external script, skipped: ${scriptUrl}`, err.message);
                            if (placeholder.parentNode) {
                                placeholder.parentNode.insertBefore(
                                    document.createComment(`[VCPdesktop] External script failed: ${scriptUrl}`),
                                    placeholder.nextSibling
                                );
                            }
                        });
                } else {
                    // 跨域/CDN 脚本：直接透传加载（如 Chart.js、Three.js 等第三方库）
                    const newScript = document.createElement('script');
                    newScript.src = oldScript.src;
                    if (oldScript.type) newScript.type = oldScript.type;
                    if (oldScript.crossOrigin) newScript.crossOrigin = oldScript.crossOrigin;
                    oldScript.replaceWith(newScript);
                    console.log(`[Desktop] CDN/external script passthrough: ${scriptUrl}`);
                }
            } else {
                // 内联脚本：沙箱包裹
                const newScript = document.createElement('script');
                newScript.textContent = buildSandboxCode(widgetId, oldScript.textContent);
                oldScript.replaceWith(newScript);
            }
        });
    }

    /**
     * 判断 script src 是否为本地/同源脚本
     * 本地脚本：file:// 协议、相对路径、同源 http(s)
     * CDN/跨域：不同域名的 http(s) URL
     * @param {string} url - script 的 src 属性值
     * @returns {boolean}
     */
    function _isLocalScript(url) {
        try {
            // 相对路径（不以协议开头）总是视为本地
            if (!url.includes('://')) return true;

            const scriptUrl = new URL(url);

            // file:// 协议始终视为本地
            if (scriptUrl.protocol === 'file:') return true;

            // 同源检查
            if (window.location.protocol === 'file:') {
                // desktop.html 自身通过 file:// 加载，所有 http(s) 视为跨域
                return false;
            }

            return scriptUrl.origin === window.location.origin;
        } catch (e) {
            // URL 解析失败，保守地视为本地
            return true;
        }
    }
    /**
     * 判断 src 是否为相对路径（无协议、非根路径、非协议相对路径）
     * @param {string} raw - script 的原始 src 属性值
     * @returns {boolean}
     */
    function _isRelativeUrl(raw) {
        if (typeof raw !== 'string' || !raw) return false;
        if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return false;
        return !raw.startsWith('/') && !raw.startsWith('\\');
    }

    /**
     * 检查当前页面是否已全局预加载了指定库
     * @param {string} url
     * @returns {boolean}
     */
    function _hasPreloadedCoreLibrary(url) {
        if (/pixi/i.test(url) && window.PIXI) return true;
        if (/three/i.test(url) && window.THREE) return true;
        if (/anime/i.test(url) && window.anime) return true;
        return false;
    }

    // ============================================================
    // 导出
    // ============================================================
    window.VCPDesktop = window.VCPDesktop || {};
    window.VCPDesktop.widget = {
        create: createWidget,
        appendContent: appendWidgetContent,
        replaceInWidgets,
        finalize: finalizeWidget,
        remove: removeWidget,
        clearAll: clearAllWidgets,
        autoResize: autoResizeWidget,
        processInlineStyles,
        processInlineScripts,
        disposeRuntime: disposeWidgetRuntime,
        getSource: getWidgetSource,
        setSource: setWidgetSource,
        createVcpApi: createWidgetVcpApi,
    };

})();
