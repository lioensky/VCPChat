// xterm scrolls its viewport in pixels but draws only the nearest whole rows.
// Track wheel distance separately from the native scrollbar.
export function mountTerminalPixelScroll(term) {
    const viewport = term.element?.querySelector('.xterm-viewport');
    const screen = term.element?.querySelector('.xterm-screen');
    if (!viewport || !screen || !term.buffer?.onBufferChange) return;

    const view = screen.ownerDocument.defaultView;
    let frame, lastTime, pendingPaint, remaining = 0, offset = 0, owned = false;

    let toBottom = false;
    let paintedHeight = 0;
    const originalHint = screen.style.willChange;

    function rowHeight() {
        const scale = view.devicePixelRatio || 1;
        return Math.round(parseFloat(screen.style.height) * scale / term.rows) / scale;
    }

    function reset() {
        cancelStep();
        frame = lastTime = pendingPaint = undefined;
        owned = toBottom = false;
        remaining = offset = 0;
        paintedHeight = 0;
        screen.style.willChange = originalHint;
        screen.style.translate = '';
        screen.style.clipPath = '';
    }

    function paint(height, top, bottom) {
        // No overscan rows: crop both edges consistently across a row boundary.
        const inset = Math.min(height / 2, top, bottom);
        // Keep fractional motion on the compositor instead of rounding each sample.
        // 经过整数位置也不切换合成层，避免停稳后再次移动。
        paintedHeight = height;
        const visual = offset;
        if (owned) screen.style.willChange = 'transform';
        screen.style.translate = `0 ${visual}px`;
        screen.style.clipPath = `inset(${Math.max(0, inset - visual)}px 0 ${Math.max(0, inset + visual)}px)`;
    }

    function sync() {
        const buffer = term.buffer.active;
        const height = rowHeight();
        if (buffer.type !== 'normal' || !buffer.baseY || term.rows < 2 || !(height > 0)) return reset();
        const top = viewport.scrollTop;
        const bottom = viewport.scrollHeight - viewport.clientHeight - top;
        const diff = buffer.viewportY * height - top;
        // xterm writes a rounded scrollTop after output. That isn't a new reading position.
        if (owned && (frame !== undefined || pendingPaint || (buffer.viewportY > 0 && buffer.viewportY < buffer.baseY))) return;
        reset();
        if (top <= 0 || bottom <= 0 || Math.abs(diff) > height / 2 + 0.01) return;
        offset = diff;
        paint(height, top, bottom);
    }

    // 下一步在两帧之间算，不在动画帧回调里算。在回调里调 scrollToLine 时，xterm 的重绘
    // 有时已经在本帧跑过、要等下一帧，有时排在后面当帧就画：换行的步子时早时晚，120 Hz 下常常隔一帧不动、
    // 下一帧走两步，看着一卡一卡。两帧之间算好，xterm 的重绘和平移都落在下一帧，每一步延迟一致。
    const channel = typeof view.MessageChannel === 'function' ? new view.MessageChannel() : null;
    let stamp = 0, stepToken = 0;
    if (channel) channel.port1.onmessage = event => {
        if (event.data === stepToken && frame === 'step') advance(stamp);
    };
    function scheduleStep() {
        frame = view.requestAnimationFrame(time => {
            if (!channel) return advance(time);
            stamp = time;
            frame = 'step';
            channel.port2.postMessage(stepToken);
        });
    }
    function cancelStep() {
        if (typeof frame === 'number') view.cancelAnimationFrame(frame);
        stepToken++;
        frame = undefined;
    }

    function advance(time) {
        frame = undefined;
        const b = term.buffer.active;
        const h = rowHeight();
        if (b.type !== 'normal' || !b.baseY || !(h > 0)) return reset();
        // Keep distance relative to the current line: xterm adjusts viewportY on scrollback eviction.
        const current = b.viewportY * h - offset;
        const limit = b.baseY * h;
        const target = Math.max(0, Math.min(limit, current + remaining));
        const dt = lastTime === undefined ? 16 : Math.max(1, Math.min(32, time - lastTime));
        lastTime = time;
        const scale = view.devicePixelRatio || 1;
        const distance = target - current;
        // 所有输入都按同一条指数缓动追目标（时间常数 30 毫秒，一格约 150 毫秒走完），
        // 不分鼠标和触控板：网页拿不到可靠的设备区分，分错了滚轮就一格一格跳。触控板连续输入时只落后约两帧。
        let next = target;
        const step = distance * (1 - Math.exp(-dt / 30));
        if (Math.abs(distance - step) * scale >= 0.5) next = current + step;
        if (next === target && toBottom) next = limit;
        remaining = next === limit ? 0 : target - next;
        // Rounding onto the last row resumes xterm's output following too early.
        const row = next >= limit ? b.baseY : Math.min(b.baseY - 1, Math.round(next / h));
        const changed = row !== b.viewportY;
        const rowDelta = row - b.viewportY;
        const previousOffset = offset;
        if (changed) term.scrollToLine(row);
        offset = b.viewportY * h - next;
        if (!remaining) lastTime = undefined;
        // The buffer moves immediately, but the renderer replaces the old rows next frame.
        const show = () => {
            pendingPaint = undefined;
            if ((next <= 0 || next >= limit) && !remaining) return reset();
            paint(h, next, limit - next);
        };
        pendingPaint = { show, waitForRows: changed && !!term.onRender, previousOffset, rowDelta };
        if (!pendingPaint.waitForRows) {
            // An unrelated output render must not present the fractional step early.
            view.requestAnimationFrame(() => {
                if (pendingPaint?.show !== show) return;
                show();
            });
        }
        if (remaining) scheduleStep();
    }

    function wheel(event) {
        const b = term.buffer.active;
        if (event.defaultPrevented || event.shiftKey || event.ctrlKey || event.metaKey || !event.deltaY ||
            b.type !== 'normal' || !b.baseY || term.rows < 2 || term.modes?.mouseTrackingMode !== 'none') return;
        const h = rowHeight();
        if (!(h > 0)) return;
        const unit = event.deltaMode === 1 ? h : event.deltaMode === 2 ? h * term.rows : 1;
        const fast = term.options.fastScrollModifier === 'alt' && event.altKey;
        const delta = event.deltaY * unit * term.options.scrollSensitivity * (fast ? term.options.fastScrollSensitivity : 1);
        const current = b.viewportY * h - offset;
        if (remaining * delta < 0) remaining = 0;
        remaining = Math.max(-current, Math.min(b.baseY * h - current, remaining + delta));
        toBottom = delta > 0 && remaining >= b.baseY * h - current;
        if (!remaining) {
            // 已到边界但最后一帧还没画完。此时让惯性输入触发原生滚动会使视口跳动。
            if (owned && (frame !== undefined || pendingPaint)) {
                event.preventDefault();
                event.stopPropagation();
            }
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        owned = true;
        if (frame === undefined) {
            // Detach before the next write can advance the bottom under our feet.
            if (delta < 0 && b.viewportY === b.baseY) advance(view.performance.now());
            else scheduleStep();
        }
    }

    // 按住正文只中断滚动，不吞掉选区、链接或终端鼠标事件。
    function stopMotion() {
        if (!owned) return;
        cancelStep();
        frame = lastTime = undefined;
        remaining = 0;
        toBottom = false;
        // 缓冲区可能比画面提前一帧换行。只撤销本步，保留历史淘汰造成的行号变化。
        const pending = pendingPaint;
        pendingPaint = undefined;
        if (pending) {
            offset = pending.previousOffset;
            if (pending.rowDelta) term.scrollToLine(term.buffer.active.viewportY - pending.rowDelta);
        }
    }

    function resize() {
        const b = term.buffer.active;
        if (!owned || pendingPaint || b.type !== 'normal' || b.viewportY <= 0 || b.viewportY >= b.baseY ||
            term.rows < 2 || rowHeight() !== paintedHeight) return reset();
        // 列数变化不应把历史中的行内位置吸回整行。
        stopMotion();
    }

    term.element.addEventListener?.('wheel', wheel, { capture: true, passive: false });
    screen.addEventListener?.('pointerdown', stopMotion, true);
    viewport.addEventListener('pointerdown', reset);
    viewport.addEventListener('scroll', sync, { passive: true });
    const subscriptions = [term.buffer.onBufferChange(reset), term.onResize(resize)];
    if (term.onRender) subscriptions.push(term.onRender(() => {
        if (pendingPaint?.waitForRows) pendingPaint.show();
    }));
    if (term.onKey) subscriptions.push(term.onKey(reset));
    sync();
    return () => {
        term.element.removeEventListener?.('wheel', wheel, true);
        screen.removeEventListener?.('pointerdown', stopMotion, true);
        viewport.removeEventListener('pointerdown', reset);
        viewport.removeEventListener('scroll', sync);
        for (const subscription of subscriptions) subscription.dispose();
        reset();
        channel?.port1.close();
    };
}
