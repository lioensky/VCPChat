export function enhanceMermaidDiagram(mermaidElement) {
    if (!mermaidElement || mermaidElement.dataset.vcpMermaidEnhanced === 'true') return;

    const svg = mermaidElement.querySelector('svg');
    if (!svg) return;

    mermaidElement.dataset.vcpMermaidEnhanced = 'true';

    const ownerDocument = mermaidElement.ownerDocument;
    if (!ownerDocument) return;
    const wrapper = ownerDocument.createElement('div');
    wrapper.className = 'mermaid-viewer';
    wrapper.dataset.scale = '1';
    wrapper.dataset.translateX = '0';
    wrapper.dataset.translateY = '0';
    const disposers = [];
    const listen = (target, type, handler, options) => {
        target.addEventListener(type, handler, options);
        disposers.push(() => target.removeEventListener(type, handler, options));
    };
    wrapper._vcpDisposers = disposers;

    const toolbar = ownerDocument.createElement('div');
    toolbar.className = 'mermaid-viewer-toolbar';
    toolbar.innerHTML = `
        <button type="button" class="mermaid-viewer-btn" data-mermaid-action="zoom-out" title="缩小">−</button>
        <button type="button" class="mermaid-viewer-btn" data-mermaid-action="reset" title="重置视图">100%</button>
        <button type="button" class="mermaid-viewer-btn" data-mermaid-action="zoom-in" title="放大">＋</button>
        <button type="button" class="mermaid-viewer-btn" data-mermaid-action="fit" title="自动适应宽高，完整显示图表">适应</button>
    `;

    const viewport = ownerDocument.createElement('div');
    viewport.className = 'mermaid-viewer-viewport';
    // 滚轮默认留给聊天滚动；点中图表（取得焦点）后滚轮才用来缩放。
    viewport.tabIndex = 0;
    viewport.title = '点击图表后滚轮缩放，按住鼠标左键拖拽平移，双击重置，Esc 或点别处退出';

    const canvas = ownerDocument.createElement('div');
    canvas.className = 'mermaid-viewer-canvas';

    // 保留 Pele 在 svg.style 中内联的 CSS 变量映射（如 --_s, --_b, --_fg），仅覆盖尺寸以便在视口中自由平移缩放
    svg.style.maxWidth = 'none';
    svg.style.height = 'auto';
    canvas.appendChild(svg);
    viewport.appendChild(canvas);

    mermaidElement.textContent = '';
    wrapper.appendChild(toolbar);
    wrapper.appendChild(viewport);
    mermaidElement.appendChild(wrapper);

    const clampScale = (scale) => Math.min(5, Math.max(0.2, scale));
    const getState = () => ({
        scale: parseFloat(wrapper.dataset.scale) || 1,
        translateX: parseFloat(wrapper.dataset.translateX) || 0,
        translateY: parseFloat(wrapper.dataset.translateY) || 0
    });
    const setState = (nextState, minimumScale = 0.2) => {
        const scale = Math.min(5, Math.max(minimumScale, nextState.scale));
        wrapper.dataset.scale = String(scale);
        wrapper.dataset.translateX = String(nextState.translateX || 0);
        wrapper.dataset.translateY = String(nextState.translateY || 0);
        canvas.style.transform = `translate(${nextState.translateX || 0}px, ${nextState.translateY || 0}px) scale(${scale})`;
        const resetButton = toolbar.querySelector('[data-mermaid-action="reset"]');
        if (resetButton) resetButton.textContent = `${Math.round(scale * 100)}%`;
    };
    const zoomAt = (targetScale, originX = viewport.clientWidth / 2, originY = viewport.clientHeight / 2) => {
        const current = getState();
        const scale = clampScale(targetScale);
        const ratio = scale / current.scale;
        setState({
            scale,
            translateX: originX - (originX - current.translateX) * ratio,
            translateY: originY - (originY - current.translateY) * ratio
        });
    };
    const resetView = () => setState({ scale: 1, translateX: 0, translateY: 0 });
    const fitToViewport = () => {
        // 按最终 DOM 的实际显示尺寸测量，而非 SVG 内部坐标；
        // 通过画布实际缩放消除当前缩放（包括过渡动画）的影响。
        const canvasRect = canvas.getBoundingClientRect();
        const svgRect = svg.getBoundingClientRect();
        const renderedScale = canvas.offsetWidth > 0 ? canvasRect.width / canvas.offsetWidth : 0;
        if (!(renderedScale > 0) || !(svgRect.width > 0) || !(svgRect.height > 0)
            || !(viewport.clientWidth > 0) || !(viewport.clientHeight > 0)) return;

        const svgWidth = svgRect.width / renderedScale;
        const svgHeight = svgRect.height / renderedScale;
        const offsetX = (svgRect.left - canvasRect.left) / renderedScale;
        const offsetY = (svgRect.top - canvasRect.top) / renderedScale;
        const availableWidth = Math.max(1, viewport.clientWidth - 32);
        const availableHeight = Math.max(1, viewport.clientHeight - 32);
        // 较小的比例自动决定适应宽度还是高度，超长图不受手动缩放的 20% 下限限制。
        const scale = Math.min(1.8, availableWidth / svgWidth, availableHeight / svgHeight);
        setState({
            scale,
            translateX: (viewport.clientWidth - svgWidth * scale) / 2 - offsetX * scale,
            translateY: (viewport.clientHeight - svgHeight * scale) / 2 - offsetY * scale
        }, Math.min(0.2, scale));
    };


    listen(toolbar, 'click', (event) => {
        const button = event.target.closest('[data-mermaid-action]');
        if (!button) return;

        event.preventDefault();
        event.stopPropagation();

        const { scale } = getState();
        const action = button.dataset.mermaidAction;
        if (action === 'zoom-in') zoomAt(scale * 1.2);
        else if (action === 'zoom-out') zoomAt(scale / 1.2);
        else if (action === 'reset') resetView();
        else if (action === 'fit') fitToViewport();
    });

    // 点到图表外面或按 Esc 就交还滚轮。
    listen(ownerDocument, 'pointerdown', (event) => {
        if (ownerDocument.activeElement === viewport && !viewport.contains(event.target)) viewport.blur();
    }, { capture: true });
    listen(viewport, 'keydown', (event) => {
        if (event.key === 'Escape') viewport.blur();
    });

    listen(viewport, 'wheel', (event) => {
        // 未点中时不拦截：翻聊天记录经过图表不会被当成缩放。
        if (ownerDocument.activeElement !== viewport || event.deltaY === 0) return;
        event.preventDefault();
        event.stopPropagation();

        const rect = viewport.getBoundingClientRect();
        const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
        zoomAt(getState().scale * factor, event.clientX - rect.left, event.clientY - rect.top);
    }, { passive: false });

    let dragState = null;
    listen(viewport, 'pointerdown', (event) => {
        if (event.button !== 0) return;

        // 下面的 preventDefault 会挡掉默认的点击聚焦，这里显式聚焦。
        viewport.focus({ preventScroll: true });
        const state = getState();
        dragState = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            originX: state.translateX,
            originY: state.translateY
        };
        wrapper._vcpPointerId = event.pointerId;
        viewport.classList.add('dragging');
        viewport.setPointerCapture?.(event.pointerId);
        event.preventDefault();
    });

    listen(viewport, 'pointermove', (event) => {
        if (!dragState || dragState.pointerId !== event.pointerId) return;

        setState({
            scale: getState().scale,
            translateX: dragState.originX + event.clientX - dragState.startX,
            translateY: dragState.originY + event.clientY - dragState.startY
        });
    });

    const endDrag = (event) => {
        if (!dragState || dragState.pointerId !== event.pointerId) return;
        dragState = null;
        delete wrapper._vcpPointerId;
        viewport.classList.remove('dragging');
        viewport.releasePointerCapture?.(event.pointerId);
    };
    listen(viewport, 'pointerup', endDrag);
    listen(viewport, 'pointercancel', endDrag);
    listen(viewport, 'dblclick', (event) => {
        event.preventDefault();
        resetView();
    });

    // 初始视图固定为 100%，仅在用户点击“适应”时自动匹配视口宽高。
    // 历史加载期间容器可能尚未完成布局，不应据此覆盖默认缩放。
    resetView();
}

export function cleanupMermaidViewers(contentDiv) {
    contentDiv?.querySelectorAll?.('.pele-diagram, .mermaid-error').forEach(el => {
        if (el._vcpMermaidRepairAbort) {
            try { el._vcpMermaidRepairAbort.abort(); } catch { /* abort cleanup */ }
            delete el._vcpMermaidRepairAbort;
        }
    });
    contentDiv?.querySelectorAll?.('.mermaid-viewer').forEach(wrapper => {
        wrapper._vcpDisposers?.splice(0).forEach(dispose => {
            try { dispose(); } catch { /* listener already removed */ }
        });
        const viewport = wrapper.querySelector('.mermaid-viewer-viewport');
        const pointerId = wrapper._vcpPointerId;
        if (pointerId !== undefined && viewport?.hasPointerCapture?.(pointerId)) {
            try { viewport.releasePointerCapture(pointerId); } catch { /* pointer already released */ }
        }
        wrapper.replaceChildren();
        delete wrapper._vcpPointerId;
    });
}
