/**
 * VCPLeonidaMotion · 雷奥奈达 × Bluma 全域动效伴生插件 (v2.1 · 零侵入视口叠层与按需生命周期架构)
 * pluginType: renderer | 自动通过 --vcp-theme-id: "leonida" 与 themes雷奥奈达.css 门控握手
 *
 * 【架构自洽原则】：
 * 1. 绝不修改 .chat-input-card 的 overflow（保障 .vcp-model-picker-popup 向上弹层 100% 可用）
 * 2. 绝不向任何 VCP 工具卡片内部插入 DOM 或附加 transform/backdrop-filter（零冲突适配全部 5 种原生工具呈现模式）
 * 3. 非雷奥奈达主题下零全局捕获监听、零轮询定时器；仅在 active === true 时按需挂载并在 destroy() 中完整回收
 *
 * 【DIY 指南 · 如何将底部圆点光海 (Dots) 切换为字符光海 (ASCII)】：
 * 搜索 [ASCII-MOD-GUIDE]：将第 20 行 `const USE_ASCII_MODE = false;` 改为 `true` 保存并刷新窗口即可！
 */
(() => {
    'use strict';

    const ID = 'vcp-leonida-motion';
    if (window.VCPFrontendPlugins?.get(ID)) return;
    const STORE_KEY = 'vcpLeonidaMotion.settings.v1';
    /* ===== [ASCII-MOD-GUIDE] false = 纯净圆点光海 (Dots) | true = 等宽字符光海 (ASCII) ===== */
    const USE_ASCII_MODE = false;
    const ASCII_RAMP = ['.', ':', '~', '+', '*', 'x', 'o', 'O', '#', '@'];

    const DEFAULTS = {
        murmurDots: true,     // 底部单框透明叠合 + 波峰飞升凝字 & 发送汇入
        afterglow: true,      // 全5种工具呈现模式通用的视口叠层触点余晖
        caustics: true,       // 0.34x 降采样海岸柔焦波光（20fps 低功耗无混合闪烁）
        holoAndTabs: true,    // 女仆日记全息微倾 + 顶栏 13° 冲刺滑块
        foleySound: false     // 零资产 Web Audio 微拟音（默认静音）
    };

    const settings = loadSettings();
    let active = false;
    let destroyed = false;
    let rafId = 0;
    let lastCausticsDraw = 0;
    let audioCtx = null;
    let composing = false;
    let prevInputVal = '';
    let pendingSendBurst = false;
    let activationCheckScheduled = false;
    let ptrX = 0.5;
    let ptrEnergy = 0.2;

    const swells = [];
    const charFlyers = [];
    const stageFlyers = [];
    const afterglowRuns = [];
    const pendingTimers = new Set();

    let causticsCv = null;
    let flightCv = null;
    let murmurCv = null;
    let mirrorEl = null;
    let thinkBadge = null;
    let thinkDots = [];
    let speedlineEl = null;
    let topbarWrap = null;
    let resizeObs = null;
    let chatMutObs = null;
    let headThemeObs = null;
    let activeEventsAbort = null;
    let lifecycleAbort = new AbortController();
    let unsubThemeUpdated = null;
    let hookedInputEl = null;
    let valueSyncQueued = false;

    function hookInputValueSetter(input) {
        if (!input || hookedInputEl === input) return;
        unhookInputValueSetter();
        const proto = Object.getPrototypeOf(input);
        const desc = Object.getOwnPropertyDescriptor(proto, 'value')
            || Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement?.prototype || {}, 'value');
        if (!desc?.get || !desc?.set) return;
        Object.defineProperty(input, 'value', {
            configurable: true,
            enumerable: desc.enumerable,
            get() {
                return desc.get.call(this);
            },
            set(nextVal) {
                desc.set.call(this, nextVal);
                if (active && !destroyed && !composing && !valueSyncQueued) {
                    valueSyncQueued = true;
                    queueMicrotask(() => {
                        valueSyncQueued = false;
                        if (active && !destroyed && !composing) syncMirrorGeometry();
                    });
                }
            }
        });
        hookedInputEl = input;
    }

    function unhookInputValueSetter() {
        if (!hookedInputEl) return;
        try { delete hookedInputEl.value; } catch { /* ignore */ }
        hookedInputEl = null;
        valueSyncQueued = false;
    }

    function trackTimeout(fn, ms) {
        const id = setTimeout(() => {
            pendingTimers.delete(id);
            if (!destroyed) fn();
        }, ms);
        pendingTimers.add(id);
        return id;
    }

    function clearTrackedTimers() {
        for (const id of pendingTimers) clearTimeout(id);
        pendingTimers.clear();
    }

    function loadSettings() {
        try {
            const raw = JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
            return { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) };
        } catch {
            return { ...DEFAULTS };
        }
    }

    function saveSettings() {
        try {
            localStorage.setItem(STORE_KEY, JSON.stringify(settings));
        } catch { /* ignore quota errors */ }
    }

    function isLightMode() {
        return document.body.classList.contains('light-theme')
            || document.body.dataset.vcpTheme === 'light';
    }

    function prefersReducedMotion() {
        return window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
    }

    function isLeonidaThemeActive() {
        try {
            const raw = getComputedStyle(document.documentElement)
                .getPropertyValue('--vcp-theme-id')
                .trim()
                .replace(/^(['"])(.*)\1$/, '$2')
                .toLowerCase();
            return raw === 'leonida';
        } catch {
            return false;
        }
    }

    function playFoley(fStart, fEnd, durMs = 24, peakGain = 0.03) {
        if (!settings.foleySound || prefersReducedMotion()) return;
        try {
            if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
            if (audioCtx.state === 'suspended') audioCtx.resume();
            const now = audioCtx.currentTime;
            const osc = audioCtx.createOscillator();
            const gain = audioCtx.createGain();
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(fStart, now);
            osc.frequency.exponentialRampToValueAtTime(fEnd, now + durMs / 1000);
            gain.gain.setValueAtTime(0.0001, now);
            gain.gain.linearRampToValueAtTime(peakGain, now + 0.004);
            gain.gain.exponentialRampToValueAtTime(0.0001, now + durMs / 1000);
            osc.connect(gain);
            gain.connect(audioCtx.destination);
            osc.start(now);
            osc.stop(now + durMs / 1000 + 0.01);
        } catch { /* ignore audio policy */ }
    }

    function syncCanvasDpr(cv, wCss, hCss) {
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const w = Math.max(4, Math.round(wCss * dpr));
        const h = Math.max(4, Math.round(hCss * dpr));
        if (cv.width !== w || cv.height !== h) {
            cv.width = w;
            cv.height = h;
        }
        return dpr;
    }

    function clipRoundedRect(ctx, x, y, w, h, r) {
        const rad = Math.max(0, Math.min(r, w / 2, h / 2));
        ctx.beginPath();
        ctx.moveTo(x + rad, y);
        ctx.arcTo(x + w, y, x + w, y + h, rad);
        ctx.arcTo(x + w, y + h, x, y + h, rad);
        ctx.arcTo(x, y + h, x, y, rad);
        ctx.arcTo(x, y, x + w, y, rad);
        ctx.closePath();
        ctx.clip();
    }

    /* =========================================================
       DOM Mount & Single-Box Mirror Geometry Sync
       ========================================================= */
    function syncTrailingNewlinePad(val) {
        if (!mirrorEl) return;
        mirrorEl.querySelector('[data-leo-nl-pad]')?.remove();
        if (val && val.endsWith('\n')) {
            const pad = document.createElement('span');
            pad.dataset.leoNlPad = '1';
            pad.textContent = '\u200B';
            mirrorEl.appendChild(pad);
        }
    }

    function setMirrorPlainText(val) {
        if (!mirrorEl) return;
        mirrorEl.textContent = val || '';
        syncTrailingNewlinePad(val);
    }

    function syncMirrorGeometry() {
        const input = document.getElementById('messageInput');
        const card = input?.closest('.chat-input-card');
        if (!input || !card || !mirrorEl) return;

        // CRITICAL for Chinese/CJK IME: while composing Pinyin, keep prevInputVal frozen at its
        // pre-composition baseline so compositionend can diff & launch Dots curves for committed chars!
        if (composing) {
            card.classList.remove('leo-mirror-engaged');
            mirrorEl.style.display = 'none';
            return;
        }

        const currentVal = input.value || '';
        if (currentVal !== prevInputVal) {
            setMirrorPlainText(currentVal);
            prevInputVal = currentVal;
            charFlyers.length = 0;
        }

        if (!active || !settings.murmurDots || prefersReducedMotion() || input.disabled) {
            card.classList.remove('leo-mirror-engaged');
            mirrorEl.style.display = 'none';
            return;
        }

        const cs = getComputedStyle(input);
        mirrorEl.style.top = `${input.offsetTop}px`;
        mirrorEl.style.left = `${input.offsetLeft}px`;
        mirrorEl.style.width = `${input.clientWidth}px`;
        mirrorEl.style.height = `${input.clientHeight}px`;
        mirrorEl.style.padding = cs.padding;
        mirrorEl.style.font = cs.font;
        mirrorEl.style.lineHeight = cs.lineHeight;
        mirrorEl.style.letterSpacing = cs.letterSpacing;
        mirrorEl.style.transform = cs.transform;
        mirrorEl.style.transformOrigin = cs.transformOrigin;

        if (currentVal.length > 0) {
            card.classList.add('leo-mirror-engaged');
            mirrorEl.style.display = 'block';
            mirrorEl.scrollTop = input.scrollTop;
        } else {
            card.classList.remove('leo-mirror-engaged');
            mirrorEl.style.display = 'none';
            mirrorEl.scrollTop = 0;
        }
    }

    function schedulePostSendSync() {
        queueMicrotask(() => {
            if (!destroyed) syncMirrorGeometry();
        });
        requestAnimationFrame(() => {
            if (destroyed) return;
            syncMirrorGeometry();
            requestAnimationFrame(() => {
                if (!destroyed) syncMirrorGeometry();
            });
        });
    }

    function launchDotsToCharSpan(spanEl, card, count = 5) {
        const cRect = card.getBoundingClientRect();
        const sRect = spanEl.getBoundingClientRect();
        if (cRect.width < 10 || (sRect.width === 0 && sRect.height === 0)) {
            spanEl.classList.remove('is-condensing');
            return;
        }
        const tx = sRect.left - cRect.left + Math.max(3, sRect.width * 0.5);
        const ty = sRect.top - cRect.top + Math.max(6, sRect.height * 0.55);
        const nx = Math.max(0.06, Math.min(0.94, tx / cRect.width));
        swells.push({ x: nx, amp: 0.92, t: performance.now() });

        const sy = cRect.height - 6;
        const revealIdx = Math.floor(count / 2);
        for (let k = 0; k < count; k++) {
            const sx = Math.max(8, Math.min(cRect.width - 8, tx + (Math.random() - 0.5) * 58));
            charFlyers.push({
                sx,
                sy,
                tx,
                ty,
                cx: (sx + tx) * 0.5 + (Math.random() - 0.5) * 36,
                cy: Math.min(sy, ty) - 14 - Math.random() * 14,
                pink: k % 2 === 0,
                ch: ASCII_RAMP[3 + Math.floor(Math.random() * (ASCII_RAMP.length - 3))],
                t0: performance.now() + k * 14,
                dur: 220 + Math.random() * 70,
                span: k === revealIdx ? spanEl : null
            });
        }
        playFoley(480 + Math.random() * 120, 680, 18, 0.022);
    }

    function launchCondensingSpans(spans, card) {
        if (!spans.length) return;
        const total = spans.length;
        const flyersPerChar = total <= 6 ? 5 : total <= 14 ? 3 : 2;
        const stepMs = Math.min(28, Math.max(8, Math.floor(220 / total)));
        requestAnimationFrame(() => {
            if (!active || destroyed || composing) {
                spans.forEach(sp => sp.classList.remove('is-condensing'));
                return;
            }
            spans.forEach((sp, idx) => {
                if (idx === 0) {
                    if (sp.isConnected && active) launchDotsToCharSpan(sp, card, flyersPerChar);
                } else {
                    trackTimeout(() => {
                        if (sp.isConnected && active && !composing) {
                            launchDotsToCharSpan(sp, card, flyersPerChar);
                        } else {
                            sp.classList.remove('is-condensing');
                        }
                    }, idx * stepMs);
                }
            });
        });
    }

    function updateMirrorContent(animateTail = false) {
        const input = document.getElementById('messageInput');
        const card = input?.closest('.chat-input-card');
        if (!input || !card || !mirrorEl) return;

        if (composing) {
            syncMirrorGeometry();
            return;
        }

        const val = input.value || '';
        if (!val || !settings.murmurDots || prefersReducedMotion()) {
            setMirrorPlainText(val);
            prevInputVal = val;
            charFlyers.length = 0;
            syncMirrorGeometry();
            return;
        }

        // Idempotent guard: TSF/Windows IMEs may fire a duplicate 'input' right after 'compositionend'
        // with the exact same value; keep live .leo-mirror-char spans intact so curves don't get aborted!
        if (val === prevInputVal) {
            const rawMirror = (mirrorEl.textContent || '').replace(/\u200B/g, '');
            if (rawMirror !== val) setMirrorPlainText(val);
            syncMirrorGeometry();
            return;
        }

        if (animateTail) {
            const oldChars = [...prevInputVal];
            const newChars = [...val];
            let pfx = 0;
            while (pfx < oldChars.length && pfx < newChars.length && oldChars[pfx] === newChars[pfx]) {
                pfx++;
            }
            let sfx = 0;
            while (
                sfx < (oldChars.length - pfx) &&
                sfx < (newChars.length - pfx) &&
                oldChars[oldChars.length - 1 - sfx] === newChars[newChars.length - 1 - sfx]
            ) {
                sfx++;
            }
            const inserted = newChars.slice(pfx, newChars.length - sfx);

            if (inserted.length > 0 && inserted.length <= 36) {
                const condensingSpans = [];
                const makeSpan = (ch) => {
                    const sp = document.createElement('span');
                    if (ch === '\n' || ch === ' ' || ch === '\t') {
                        sp.textContent = ch;
                    } else {
                        sp.className = 'leo-mirror-char is-condensing';
                        sp.textContent = ch;
                        condensingSpans.push(sp);
                    }
                    return sp;
                };

                if (sfx === 0 && pfx === oldChars.length) {
                    if (!prevInputVal) {
                        mirrorEl.innerHTML = '';
                    } else {
                        mirrorEl.querySelector('[data-leo-nl-pad]')?.remove();
                    }
                    inserted.forEach(ch => mirrorEl.appendChild(makeSpan(ch)));
                } else {
                    mirrorEl.innerHTML = '';
                    if (pfx > 0) {
                        mirrorEl.appendChild(document.createTextNode(oldChars.slice(0, pfx).join('')));
                    }
                    inserted.forEach(ch => mirrorEl.appendChild(makeSpan(ch)));
                    if (sfx > 0) {
                        mirrorEl.appendChild(document.createTextNode(newChars.slice(newChars.length - sfx).join('')));
                    }
                }

                syncTrailingNewlinePad(val);
                prevInputVal = val;
                syncMirrorGeometry();
                launchCondensingSpans(condensingSpans, card);
                return;
            }
        }

        setMirrorPlainText(val);
        if (animateTail) swells.push({ x: 0.5, amp: 0.65, t: performance.now() });
        prevInputVal = val;
        syncMirrorGeometry();
    }

    function triggerCrossScreenConvergence(targetBubble) {
        if (!settings.murmurDots || prefersReducedMotion()) return;
        const input = document.getElementById('messageInput');
        const card = input?.closest('.chat-input-card');
        if (!card || !targetBubble) return;

        const cRect = card.getBoundingClientRect();
        const tRect = targetBubble.getBoundingClientRect();
        if (cRect.width < 10 || tRect.width < 10) return;

        swells.push({ x: 0.72, amp: 1.25, t: performance.now() });
        playFoley(520, 880, 44, 0.036);

        const sy = cRect.bottom - 10;
        const txBase = tRect.left + tRect.width * 0.65;
        const tyBase = tRect.top + Math.min(28, tRect.height * 0.5);

        for (let i = 0; i < 16; i++) {
            const sx = cRect.left + cRect.width * (0.2 + Math.random() * 0.65);
            const tx = txBase + (Math.random() - 0.5) * Math.min(90, tRect.width * 0.5);
            const ty = tyBase + (Math.random() - 0.5) * 14;
            stageFlyers.push({
                sx,
                sy,
                tx,
                ty,
                cx: (sx + tx) * 0.5 + (Math.random() - 0.5) * 95,
                cy: Math.min(sy, ty) - 28 - Math.random() * 38,
                pink: i % 2 === 0,
                t0: performance.now() + i * 13,
                dur: 330 + Math.random() * 110,
                hitEl: i === 12 ? targetBubble : null
            });
        }
    }

    /* =========================================================
       Afterglow Viewport-Overlay Helpers (All 5 Tool Modes)
       ========================================================= */
    function perimPoint(w, h, s) {
        const P = 2 * (w + h);
        const d = ((s % P) + P) % P;
        if (d < w) return { x: d, y: 1.5 };
        if (d < w + h) return { x: w - 1.5, y: d - w };
        if (d < 2 * w + h) return { x: w - (d - w - h), y: h - 1.5 };
        return { x: 1.5, y: h - (d - 2 * w - h) };
    }

    function closestPerimS(w, h, x, y) {
        const cands = [
            { s: Math.max(0, Math.min(w, x)), dist: Math.abs(y) },
            { s: w + Math.max(0, Math.min(h, y)), dist: Math.abs(w - x) },
            { s: w + h + (w - Math.max(0, Math.min(w, x))), dist: Math.abs(h - y) },
            { s: 2 * w + h + (h - Math.max(0, Math.min(h, y))), dist: Math.abs(x) }
        ];
        cands.sort((a, b) => a.dist - b.dist);
        return cands[0].s;
    }

    /**
     * Resolve the clean visual target for Afterglow across all 5 native tool presentation modes:
     * - legacy: .vcp-tool-use-bubble / .vcp-tool-result-bubble / .vcp-tool-call-summary-bubble / .vcp-thought-chain-bubble
     * - grouped / process / inline: .vcp-tool-process-toggle (group header -> trace group/row)
     * - compact / grouped / inline / process item: .vcp-tool-row-toggle (row -> trace card or row underline)
     */
    function resolveToolAfterglowTarget(clickTarget) {
        if (!clickTarget?.closest || clickTarget.closest('pre, code, a, .vcp-tool-result-delete-btn')) {
            return null;
        }

        // 1. Next UI Group / Turn toggle (.vcp-tool-process-toggle)
        const processBtn = clickTarget.closest('.vcp-tool-process-toggle');
        if (processBtn) {
            const presentation = processBtn.closest('[data-vcp-tool-presentation]')?.dataset.vcpToolPresentation || '';
            const group = processBtn.closest('.vcp-tool-process');
            if (presentation === 'inline' || presentation === 'process') {
                return { el: processBtn, style: 'rail' };
            }
            return { el: group || processBtn, style: 'box' };
        }

        // 2. Next UI Presented tool row toggle (.vcp-tool-row-toggle)
        const rowBtn = clickTarget.closest('.vcp-tool-row-toggle');
        if (rowBtn) {
            const presentation = rowBtn.closest('[data-vcp-tool-presentation]')?.dataset.vcpToolPresentation || '';
            if (presentation === 'inline' || presentation === 'process') {
                return { el: rowBtn, style: 'rail' };
            }
            const card = rowBtn.closest('.vcp-tool-presented') || rowBtn;
            return { el: card, style: 'box' };
        }

        // 3. Legacy tool cards & thought chain bubbles (header / summary clicks only)
        const legacyHeader = clickTarget.closest(
            '.vcp-tool-use-bubble:not(.vcp-tool-presented) .vcp-tool-summary,' +
            '.vcp-tool-result-bubble:not(.vcp-tool-presented) .vcp-tool-result-header,' +
            '.vcp-tool-call-summary-bubble:not(.vcp-tool-presented) .vcp-tool-call-summary-header,' +
            '.vcp-thought-chain-bubble .thought-chain-header,' +
            '.vcp-thought-chain-bubble summary'
        );
        if (legacyHeader) {
            const card = legacyHeader.closest('.vcp-tool-use-bubble, .vcp-tool-result-bubble, .vcp-tool-call-summary-bubble, .vcp-thought-chain-bubble');
            if (card) return { el: card, style: 'box' };
        }

        return null;
    }

    function mountDomLayers() {
        const causticsHost = document.querySelector('main.main-content') || document.body;
        if (!causticsCv) {
            causticsCv = document.createElement('canvas');
            causticsCv.id = 'vcpLeonidaCausticsCanvas';
            causticsCv.className = 'leo-motion-only';
            causticsCv.width = 280;
            causticsCv.height = 158;
            causticsHost.prepend(causticsCv);
        } else if (causticsCv.parentElement !== causticsHost) {
            causticsHost.prepend(causticsCv);
        }
        if (!flightCv) {
            flightCv = document.createElement('canvas');
            flightCv.id = 'vcpLeonidaFlightCanvas';
            flightCv.className = 'leo-motion-only';
            document.body.appendChild(flightCv);
        }
        if (!speedlineEl) {
            speedlineEl = document.createElement('div');
            speedlineEl.className = 'leo-dash-speedline leo-motion-only';
            document.body.appendChild(speedlineEl);
        }

        const input = document.getElementById('messageInput');
        const card = input?.closest('.chat-input-card');
        if (card && !murmurCv) {
            murmurCv = document.createElement('canvas');
            murmurCv.className = 'leo-murmur-canvas leo-motion-only';
            card.prepend(murmurCv);

            mirrorEl = document.createElement('div');
            mirrorEl.className = 'leo-input-mirror leo-motion-only';
            mirrorEl.setAttribute('aria-hidden', 'true');
            card.appendChild(mirrorEl);

            thinkBadge = document.createElement('div');
            thinkBadge.className = 'leo-thinking-badge leo-motion-only';
            thinkBadge.setAttribute('aria-hidden', 'true');
            const grid = document.createElement('span');
            grid.className = 'leo-thinking-grid';
            thinkDots = [];
            for (let i = 0; i < 16; i++) {
                const d = document.createElement('span');
                d.className = 'leo-thinking-dot';
                grid.appendChild(d);
                thinkDots.push(d);
            }
            const lbl = document.createElement('span');
            lbl.textContent = 'Leonida Flow';
            thinkBadge.append(grid, lbl);
            card.appendChild(thinkBadge);

        }

        if (input && card) {
            hookInputValueSetter(input);
            if (!resizeObs && typeof ResizeObserver === 'function') {
                resizeObs = new ResizeObserver(() => syncMirrorGeometry());
                resizeObs.observe(input);
                resizeObs.observe(card);
            }
        }

        const topActions = document.querySelector('.next-ui-topbar-actions');
        if (topActions && !topbarWrap) {
            topbarWrap = document.createElement('div');
            topbarWrap.className = 'leo-topbar-wrap leo-motion-only';
            topbarWrap.innerHTML = `
                <button type="button" class="leo-topbar-btn" title="雷奥奈达 · Bluma 动效控制台" aria-label="雷奥奈达动效设置">
                    <span>🌴</span><span>Leonida</span>
                </button>
                <div class="leo-topbar-popover" role="dialog" aria-label="雷奥奈达动效开关">
                    <div style="font-weight:700;font-size:11.5px;opacity:.85;padding-bottom:4px;border-bottom:1px solid rgb(255 141 161 / 24%);">
                        🦩 雷奥奈达 · Bluma 动效矩阵
                    </div>
                    <label class="leo-pop-row"><span>🌊 单框 Dots 凝字 & 汇入</span><input type="checkbox" data-k="murmurDots"></label>
                    <label class="leo-pop-row"><span>🔥 工具折叠触点余晖</span><input type="checkbox" data-k="afterglow"></label>
                    <label class="leo-pop-row"><span>✨ 0.34× 海岸柔焦波光</span><input type="checkbox" data-k="caustics"></label>
                    <label class="leo-pop-row"><span>📔 日记全息倾角 & 冲刺栏</span><input type="checkbox" data-k="holoAndTabs"></label>
                    <label class="leo-pop-row"><span>🔊 WebAudio 微拟音</span><input type="checkbox" data-k="foleySound"></label>
                </div>
            `;
            topActions.prepend(topbarWrap);

            const btn = topbarWrap.querySelector('.leo-topbar-btn');
            const pop = topbarWrap.querySelector('.leo-topbar-popover');
            topbarWrap.querySelectorAll('input[data-k]').forEach(chk => {
                const k = chk.dataset.k;
                chk.checked = Boolean(settings[k]);
                chk.addEventListener('change', () => {
                    settings[k] = chk.checked;
                    saveSettings();
                    if (causticsCv) causticsCv.style.display = settings.caustics ? 'block' : 'none';
                    updateMirrorContent(false);
                    playFoley(520, chk.checked ? 820 : 380, 28);
                });
            });
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                pop.classList.toggle('is-open');
                playFoley(560, 760, 22);
            });
        }

        if (causticsCv) causticsCv.style.display = settings.caustics ? 'block' : 'none';
        updateMirrorContent(false);
    }

    function mountActiveListeners() {
        if (activeEventsAbort) return;
        activeEventsAbort = new AbortController();
        const { signal } = activeEventsAbort;

        document.addEventListener('mousemove', (e) => {
            if (!active) return;
            const card = e.target?.closest?.('.chat-input-card');
            if (card) {
                const r = card.getBoundingClientRect();
                ptrX = Math.max(0.05, Math.min(0.95, (e.clientX - r.left) / Math.max(1, r.width)));
                ptrEnergy = 0.85;
            }
            if (settings.holoAndTabs) {
                const holo = e.target?.closest?.('.maid-diary-bubble');
                if (holo) {
                    const r = holo.getBoundingClientRect();
                    const nx = (e.clientX - r.left) / Math.max(1, r.width);
                    const ny = (e.clientY - r.top) / Math.max(1, r.height);
                    const rx = (0.5 - ny) * 6;
                    const ry = (nx - 0.5) * 6;
                    holo.style.transform = `perspective(820px) rotateX(${rx.toFixed(2)}deg) rotateY(${ry.toFixed(2)}deg)`;
                    holo.dataset.leoTilted = '1';
                } else {
                    document.querySelectorAll('[data-leo-tilted="1"]').forEach(el => {
                        el.style.transform = '';
                        delete el.dataset.leoTilted;
                    });
                }
            }
        }, { passive: true, signal });

        document.addEventListener('compositionstart', (e) => {
            if (e.target?.id === 'messageInput') {
                composing = true;
                mirrorEl?.querySelectorAll('.is-condensing').forEach(el => el.classList.remove('is-condensing'));
                syncMirrorGeometry();
            }
        }, { capture: true, signal });

        document.addEventListener('compositionend', (e) => {
            if (e.target?.id === 'messageInput') {
                composing = false;
                updateMirrorContent(true);
            }
        }, { capture: true, signal });

        document.addEventListener('focusout', (e) => {
            if (e.target?.id === 'messageInput' && composing) {
                composing = false;
                updateMirrorContent(false);
            }
        }, { capture: true, signal });

        document.addEventListener('input', (e) => {
            if (e.target?.id === 'messageInput') {
                if (!active) return;
                if (composing || e.isComposing) {
                    composing = true;
                    syncMirrorGeometry();
                } else {
                    updateMirrorContent(true);
                }
            }
        }, { capture: true, signal });

        document.addEventListener('scroll', (e) => {
            if (e.target?.id === 'messageInput' && mirrorEl) {
                mirrorEl.scrollTop = e.target.scrollTop;
            }
        }, { capture: true, signal });

        document.addEventListener('keydown', (e) => {
            if (!active || e.target?.id !== 'messageInput') return;
            if (e.key === 'Enter' && !e.shiftKey && !composing) {
                if (e.target.value.trim()) {
                    pendingSendBurst = true;
                    trackTimeout(() => { pendingSendBurst = false; }, 1200);
                }
                schedulePostSendSync();
            }
        }, { capture: true, signal });

        document.addEventListener('click', (e) => {
            if (!active) return;
            const target = e.target;
            const pop = topbarWrap?.querySelector('.leo-topbar-popover');
            if (pop?.classList.contains('is-open') && !topbarWrap.contains(target)) {
                pop.classList.remove('is-open');
            }
            if (!target?.closest) return;

            if (target.closest('#sendMessageBtn, .chat-send-button')) {
                const input = document.getElementById('messageInput');
                if (input?.value.trim()) {
                    pendingSendBurst = true;
                    trackTimeout(() => { pendingSendBurst = false; }, 1200);
                }
                schedulePostSendSync();
            }

            if (settings.afterglow && !prefersReducedMotion()) {
                const hit = resolveToolAfterglowTarget(target);
                if (hit?.el) {
                    const r = hit.el.getBoundingClientRect();
                    if (r.width > 12 && r.height > 12) {
                        const relX = Math.max(0, Math.min(r.width, e.clientX - r.left));
                        const relY = Math.max(0, Math.min(r.height, e.clientY - r.top));
                        afterglowRuns.push({
                            el: hit.el,
                            style: hit.style,
                            clickRatioX: relX / Math.max(1, r.width),
                            s0: closestPerimS(r.width, r.height, relX, relY),
                            t0: performance.now(),
                            dur: hit.style === 'rail' ? 680 : 880
                        });
                        playFoley(500, 760, 26, 0.026);
                    }
                }
            }

            if (settings.holoAndTabs && !prefersReducedMotion()) {
                const tab = target.closest('.next-ui-tab');
                if (tab && speedlineEl) {
                    const r = tab.getBoundingClientRect();
                    tab.animate?.([
                        { transform: 'skewX(-13deg) scaleX(1.07)' },
                        { transform: 'skewX(4deg) scaleX(0.96)', offset: 0.68 },
                        { transform: 'none' }
                    ], { duration: 320, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
                    speedlineEl.style.top = `${r.bottom - 2}px`;
                    speedlineEl.style.left = `${Math.max(8, r.left - 18)}px`;
                    speedlineEl.style.width = `${r.width + 36}px`;
                    speedlineEl.style.opacity = '0.9';
                    trackTimeout(() => {
                        if (speedlineEl) speedlineEl.style.opacity = '0';
                    }, 220);
                    playFoley(590, 380, 24, 0.028);
                }
            }

            if (target.closest('.copy-code-button')) {
                playFoley(640, 940, 34, 0.03);
            }
        }, { capture: true, signal });

        const chatMessages = document.getElementById('chatMessages');
        if (chatMessages && !chatMutObs) {
            chatMutObs = new MutationObserver((mutations) => {
                if (!active) return;
                for (const m of mutations) {
                    for (const node of m.addedNodes) {
                        if (node.nodeType !== 1 || !node.classList?.contains('message-item')) continue;
                        const md = node.querySelector('.md-content') || node;
                        md.classList.add('leo-velvet-enter');
                        if (pendingSendBurst && node.classList.contains('user')) {
                            pendingSendBurst = false;
                            requestAnimationFrame(() => {
                                if (active && !destroyed) triggerCrossScreenConvergence(md);
                            });
                        }
                    }
                }
            });
            chatMutObs.observe(chatMessages, { childList: true });
        }
    }

    function unmountActiveRuntime() {
        if (rafId) {
            cancelAnimationFrame(rafId);
            rafId = 0;
        }
        if (activeEventsAbort) {
            activeEventsAbort.abort();
            activeEventsAbort = null;
        }
        unhookInputValueSetter();
        resizeObs?.disconnect();
        resizeObs = null;
        chatMutObs?.disconnect();
        chatMutObs = null;
        composing = false;
        pendingSendBurst = false;
        swells.length = 0;
        charFlyers.length = 0;
        stageFlyers.length = 0;
        afterglowRuns.length = 0;
        document.querySelector('.chat-input-card')?.classList.remove('leo-mirror-engaged');
        topbarWrap?.querySelector('.leo-topbar-popover')?.classList.remove('is-open');
        document.querySelectorAll('[data-leo-tilted="1"]').forEach(el => {
            el.style.transform = '';
            delete el.dataset.leoTilted;
        });
        if (mirrorEl) mirrorEl.style.display = 'none';
        if (flightCv) flightCv.getContext('2d')?.clearRect(0, 0, flightCv.width, flightCv.height);
        if (murmurCv) murmurCv.getContext('2d')?.clearRect(0, 0, murmurCv.width, murmurCv.height);
    }

    /* =========================================================
       Main Render Loop (Auto-Sleeps When Theme Inactive)
       ========================================================= */
    function renderLoop(now) {
        if (!active || destroyed) {
            rafId = 0;
            return;
        }
        const liveInput = document.getElementById('messageInput');
        if (!composing && liveInput && liveInput.value !== prevInputVal) {
            syncMirrorGeometry();
        }
        if (prefersReducedMotion()) {
            syncMirrorGeometry();
            rafId = requestAnimationFrame(renderLoop);
            return;
        }

        const t = now * 0.001;
        const light = isLightMode();
        ptrEnergy *= 0.96;

        // 1. 0.34x Downsampled Coastal Caustics (throttled to ~20fps, normal alpha for zero compositor jitter)
        if (causticsCv && settings.caustics && (now - lastCausticsDraw >= 50)) {
            lastCausticsDraw = now;
            const cctx = causticsCv.getContext('2d');
            if (cctx) {
            const w = causticsCv.width;
            const h = causticsCv.height;
            cctx.clearRect(0, 0, w, h);

            // 1a. Three drifting coastal twilight / lagoon light swells
            const cols = light
                ? [
                    ['rgba(56, 173, 169, 0.44)', 'rgba(56, 173, 169, 0.16)'],
                    ['rgba(255, 141, 161, 0.38)', 'rgba(255, 141, 161, 0.14)'],
                    ['rgba(46, 74, 125, 0.28)', 'rgba(46, 74, 125, 0.08)']
                ]
                : [
                    ['rgba(255, 141, 161, 0.42)', 'rgba(255, 141, 161, 0.14)'],
                    ['rgba(155, 107, 158, 0.36)', 'rgba(155, 107, 158, 0.12)'],
                    ['rgba(56, 173, 169, 0.38)', 'rgba(56, 173, 169, 0.12)']
                ];

            for (let i = 0; i < 3; i++) {
                const cx = w * (0.20 + 0.30 * i + 0.16 * Math.sin(t * (0.42 + i * 0.12) + i * 1.9));
                const cy = h * (0.42 + 0.28 * Math.cos(t * (0.34 + i * 0.11) + i * 2.2));
                const rad = w * (0.40 + 0.06 * Math.sin(t * 0.72 + i));
                const g = cctx.createRadialGradient(cx, cy, 2, cx, cy, rad);
                g.addColorStop(0, cols[i][0]);
                g.addColorStop(0.45, cols[i][1]);
                g.addColorStop(1, 'rgba(0,0,0,0)');
                cctx.fillStyle = g;
                cctx.fillRect(0, 0, w, h);
            }

            // 1b. Two gentle slanted water caustic ribbons gliding across the bay
            cctx.save();
            for (let b = 0; b < 2; b++) {
                const shift = ((t * (0.045 + b * 0.02) + b * 0.5) % 1.6) - 0.3;
                const x0 = w * shift;
                const band = cctx.createLinearGradient(x0 - w * 0.22, 0, x0 + w * 0.22, h);
                const bandColor = light
                    ? (b === 0 ? 'rgba(255, 255, 255, 0.28)' : 'rgba(56, 173, 169, 0.24)')
                    : (b === 0 ? 'rgba(255, 141, 161, 0.20)' : 'rgba(56, 173, 169, 0.20)');
                band.addColorStop(0, 'rgba(0,0,0,0)');
                band.addColorStop(0.5, bandColor);
                band.addColorStop(1, 'rgba(0,0,0,0)');
                cctx.fillStyle = band;
                cctx.fillRect(0, 0, w, h);
            }
            cctx.restore();
            }
        }

        // 2. Bottom-Edge Pure Dots Ocean + Single-Box Condensation Flyers
        const card = murmurCv?.parentElement;
        if (murmurCv && card && settings.murmurDots) {
            const cRect = card.getBoundingClientRect();
            const ctx = cRect.width > 20 && cRect.height > 20 ? murmurCv.getContext('2d') : null;
            if (ctx) {
                const dpr = syncCanvasDpr(murmurCv, cRect.width, cRect.height);
                ctx.save();
                ctx.scale(dpr, dpr);
                ctx.clearRect(0, 0, cRect.width, cRect.height);
                const cardRadius = parseFloat(getComputedStyle(card).borderRadius) || 14;
                clipRoundedRect(ctx, 0, 0, cRect.width, cRect.height, cardRadius);

                if (USE_ASCII_MODE) {
                    ctx.font = '600 9px monospace';
                    ctx.textAlign = 'center';
                }

                for (let i = swells.length - 1; i >= 0; i--) {
                    if (now - swells[i].t > 880) swells.splice(i, 1);
                }

                const cols = Math.max(32, Math.floor(cRect.width / 8.5));
                const rows = 4;
                const cw = cRect.width / cols;
                for (let c = 0; c < cols; c++) {
                    const nx = c / (cols - 1);
                    let e = 0.20 + 0.11 * Math.sin(nx * 8.5 - t * 2.3) + 0.07 * Math.cos(nx * 14 + t * 1.6);
                    const dp = (nx - ptrX) / 0.11;
                    e += ptrEnergy * Math.exp(-0.5 * dp * dp);
                    for (let s = 0; s < swells.length; s++) {
                        const age = (now - swells[s].t) / 880;
                        const ds = (nx - swells[s].x) / (0.07 + age * 0.14);
                        e += swells[s].amp * (1 - age) * Math.exp(-0.5 * ds * ds);
                    }
                    e = Math.max(0, Math.min(1, e));
                    const maxH = 6 + e * 22;
                    for (let r = 0; r < rows; r++) {
                        const yb = 3.5 + r * 6;
                        if (yb > maxH) continue;
                        const le = Math.max(0, Math.min(1, 1 - (yb / maxH) * 0.8));
                        if (le < 0.12) continue;
                        const x = (c + 0.5) * cw;
                        const y = cRect.height - yb;
                        const pink = Math.sin(nx * 4.2 + t * 0.7) > -0.08;
                        ctx.fillStyle = light
                            ? (pink ? `rgba(214,69,100,${(0.20 + le * 0.56).toFixed(2)})` : `rgba(36,145,140,${(0.20 + le * 0.56).toFixed(2)})`)
                            : (pink ? `rgba(255,141,161,${(0.22 + le * 0.64).toFixed(2)})` : `rgba(56,173,169,${(0.22 + le * 0.64).toFixed(2)})`);
                        if (USE_ASCII_MODE) {
                            const bi = Math.min(ASCII_RAMP.length - 1, Math.floor(le * ASCII_RAMP.length));
                            ctx.fillText(ASCII_RAMP[bi], x, y);
                        } else {
                            ctx.beginPath();
                            ctx.arc(x, y, 0.9 + le * 1.8, 0, Math.PI * 2);
                            ctx.fill();
                        }
                    }
                }

                for (let f = charFlyers.length - 1; f >= 0; f--) {
                    const p = charFlyers[f];
                    const u = (now - p.t0) / p.dur;
                    if (u < 0) continue;
                    if (u >= 1) {
                        if (p.span) p.span.classList.remove('is-condensing');
                        charFlyers.splice(f, 1);
                        continue;
                    }
                    const eu = 1 - Math.pow(1 - u, 3);
                    const x = (1 - eu) * (1 - eu) * p.sx + 2 * (1 - eu) * eu * p.cx + eu * eu * p.tx;
                    const y = (1 - eu) * (1 - eu) * p.sy + 2 * (1 - eu) * eu * p.cy + eu * eu * p.ty;
                    const a = Math.sin(u * Math.PI);
                    ctx.fillStyle = p.pink ? `rgba(255,141,161,${a.toFixed(2)})` : `rgba(56,173,169,${a.toFixed(2)})`;
                    if (USE_ASCII_MODE) {
                        ctx.fillText(p.ch, x, y);
                    } else {
                        ctx.beginPath();
                        ctx.arc(x, y, 2.0, 0, Math.PI * 2);
                        ctx.fill();
                    }
                }
                ctx.restore();
            }
        } else if (murmurCv) {
            murmurCv.getContext('2d')?.clearRect(0, 0, murmurCv.width, murmurCv.height);
        }

        // 3. Unified Viewport Overlay: Cross-Screen Send Flyers + Zero-Invasion Tool Afterglow
        const fctx = flightCv && (stageFlyers.length > 0 || afterglowRuns.length > 0)
            ? flightCv.getContext('2d')
            : null;
        if (fctx) {
            const dpr = syncCanvasDpr(flightCv, window.innerWidth, window.innerHeight);
            fctx.save();
            fctx.scale(dpr, dpr);
            fctx.clearRect(0, 0, window.innerWidth, window.innerHeight);

            // 3a. Send-to-bubble convergence flyers
            for (let i = stageFlyers.length - 1; i >= 0; i--) {
                const p = stageFlyers[i];
                const u = (now - p.t0) / p.dur;
                if (u < 0) continue;
                if (u >= 1) {
                    if (p.hitEl) {
                        p.hitEl.classList.remove('leo-converge-hit');
                        void p.hitEl.offsetWidth;
                        p.hitEl.classList.add('leo-converge-hit');
                    }
                    stageFlyers.splice(i, 1);
                    continue;
                }
                const eu = 1 - Math.pow(1 - u, 3);
                const x = (1 - eu) * (1 - eu) * p.sx + 2 * (1 - eu) * eu * p.cx + eu * eu * p.tx;
                const y = (1 - eu) * (1 - eu) * p.sy + 2 * (1 - eu) * eu * p.cy + eu * eu * p.ty;
                const tu = Math.max(0, eu - 0.14);
                const px = (1 - tu) * (1 - tu) * p.sx + 2 * (1 - tu) * tu * p.cx + tu * tu * p.tx;
                const py = (1 - tu) * (1 - tu) * p.sy + 2 * (1 - tu) * tu * p.cy + tu * tu * p.ty;
                const a = Math.sin(u * Math.PI);
                const col = p.pink ? `rgba(255,141,161,${a.toFixed(2)})` : `rgba(56,173,169,${a.toFixed(2)})`;
                fctx.strokeStyle = col;
                fctx.lineWidth = 2;
                fctx.beginPath();
                fctx.moveTo(px, py);
                fctx.lineTo(x, y);
                fctx.stroke();
                fctx.fillStyle = '#FFFFFF';
                fctx.beginPath();
                fctx.arc(x, y, 2.1, 0, Math.PI * 2);
                fctx.fill();
            }

            // 3b. Tool Afterglow clipped cleanly inside chat scroll container
            if (afterglowRuns.length > 0) {
                const chatBox = document.querySelector('.chat-messages-container') || document.getElementById('chatMessages');
                fctx.save();
                if (chatBox) {
                    const cbR = chatBox.getBoundingClientRect();
                    fctx.beginPath();
                    fctx.rect(cbR.left, cbR.top, cbR.width, cbR.height);
                    fctx.clip();
                }

                for (let i = afterglowRuns.length - 1; i >= 0; i--) {
                    const run = afterglowRuns[i];
                    const u = (now - run.t0) / run.dur;
                    if (!run.el.isConnected || u >= 1) {
                        afterglowRuns.splice(i, 1);
                        continue;
                    }
                    const r = run.el.getBoundingClientRect();
                    if (r.width < 8 || r.height < 8) {
                        afterglowRuns.splice(i, 1);
                        continue;
                    }
                    const fade = 1 - u;

                    if (run.style === 'rail') {
                        // Inline / Process compact mode: bi-directional glowing coastal rail along row bottom
                        const originX = r.left + r.width * run.clickRatioX;
                        const y = r.bottom - 1;
                        const span = r.width * 0.72 * (1 - Math.pow(1 - u, 2.5));
                        for (const dir of [-1, 1]) {
                            for (let s = 0; s < 14; s++) {
                                const dist = span - s * 5;
                                if (dist < 0) continue;
                                const px = originX + dir * dist;
                                if (px < r.left || px > r.right) continue;
                                const a = fade * (1 - s / 14) * 0.9;
                                fctx.fillStyle = s < 6
                                    ? `rgba(255,141,161,${a.toFixed(2)})`
                                    : `rgba(56,173,169,${a.toFixed(2)})`;
                                fctx.beginPath();
                                fctx.arc(px, y, 2.0 - s * 0.08, 0, Math.PI * 2);
                                fctx.fill();
                            }
                        }
                    } else {
                        // Legacy / Grouped / Compact card mode: click-origin perimeter trace
                        const P = 2 * (r.width + r.height);
                        const travel = P * 0.52 * (1 - Math.pow(1 - u, 2.4));
                        for (const dir of [-1, 1]) {
                            for (let s = 0; s < 18; s++) {
                                const tail = travel - s * 4.5;
                                if (tail < 0) continue;
                                const pt = perimPoint(r.width, r.height, run.s0 + dir * tail);
                                const a = fade * (1 - s / 18) * 0.9;
                                fctx.fillStyle = s < 7
                                    ? `rgba(255,141,161,${a.toFixed(2)})`
                                    : `rgba(56,173,169,${a.toFixed(2)})`;
                                fctx.beginPath();
                                fctx.arc(r.left + pt.x, r.top + pt.y, 2.1 - s * 0.08, 0, Math.PI * 2);
                                fctx.fill();
                            }
                        }
                    }
                }
                fctx.restore();
            }

            fctx.restore();
            if (stageFlyers.length === 0 && afterglowRuns.length === 0) {
                flightCv.getContext('2d')?.clearRect(0, 0, flightCv.width, flightCv.height);
            }
        }

        // 4. Thinking 4x4 Matrix Animation when Streaming
        if (thinkBadge && thinkDots.length === 16 && card?.matches('.has-streaming-reply, .has-parked-stream')) {
            const parked = card.classList.contains('has-parked-stream');
            for (let idx = 0; idx < 16; idx++) {
                const r = Math.floor(idx / 4);
                const c = idx % 4;
                const v = parked
                    ? 0.5 + 0.5 * Math.sin(t * 6.2 - c * 1.3 + (r % 2) * 1.2)
                    : 0.5 + 0.5 * Math.sin(t * 4.8 - (r + c) * 0.85);
                thinkDots[idx].style.opacity = (0.18 + v * 0.82).toFixed(2);
                thinkDots[idx].style.background = c > 1 ? '#38ADA9' : '#FF8DA1';
            }
        }

        rafId = requestAnimationFrame(renderLoop);
    }

    function refreshActivation() {
        if (destroyed) return;
        const shouldBeActive = isLeonidaThemeActive();
        if (shouldBeActive === active) {
            if (active) {
                mountDomLayers();
                syncMirrorGeometry();
            }
            return;
        }
        active = shouldBeActive;
        document.body.classList.toggle('vcp-leonida-motion-active', active);

        if (active) {
            mountDomLayers();
            mountActiveListeners();
            syncMirrorGeometry();
            if (!rafId) rafId = requestAnimationFrame(renderLoop);
        } else {
            unmountActiveRuntime();
        }
    }

    function scheduleActivationRefresh() {
        if (destroyed || activationCheckScheduled) return;
        activationCheckScheduled = true;
        queueMicrotask(() => {
            activationCheckScheduled = false;
            refreshActivation();
        });
    }

    function observeThemeSignals() {
        const signal = lifecycleAbort.signal;
        window.addEventListener('vcp-wallpaper-scope-changed', scheduleActivationRefresh, { signal });
        window.addEventListener('ui-mode-changed', scheduleActivationRefresh, { signal });

        const unsub = window.electronAPI?.onThemeUpdated?.(() => {
            scheduleActivationRefresh();
            trackTimeout(refreshActivation, 60);
        });
        if (typeof unsub === 'function') {
            unsubThemeUpdated = unsub;
        }

        if (typeof MutationObserver === 'function') {
            const bindStylesheetLoad = (node) => {
                if (node?.nodeType === 1 && (node.tagName === 'LINK' || node.tagName === 'STYLE')) {
                    if (node.tagName === 'LINK') {
                        node.addEventListener('load', scheduleActivationRefresh, { signal });
                    }
                    scheduleActivationRefresh();
                }
            };
            headThemeObs = new MutationObserver((mutations) => {
                for (const m of mutations) {
                    if (m.type === 'childList') {
                        m.addedNodes.forEach(bindStylesheetLoad);
                        if (m.removedNodes.length > 0) scheduleActivationRefresh();
                    } else if (m.type === 'attributes') {
                        scheduleActivationRefresh();
                    }
                }
            });
            if (document.head) {
                document.head.querySelectorAll('link[rel="stylesheet"]').forEach(link => {
                    link.addEventListener('load', scheduleActivationRefresh, { signal });
                });
                headThemeObs.observe(document.head, {
                    childList: true,
                    subtree: true,
                    attributes: true,
                    attributeFilter: ['href', 'disabled']
                });
            }
            headThemeObs.observe(document.documentElement, {
                attributes: true,
                attributeFilter: ['class', 'style', 'data-ui-mode', 'data-vcp-theme']
            });
            if (document.body) {
                headThemeObs.observe(document.body, {
                    attributes: true,
                    attributeFilter: ['class', 'data-vcp-theme', 'data-theme-pending']
                });
            }
        }
    }

    function destroy() {
        if (destroyed) return;
        destroyed = true;
        active = false;

        unmountActiveRuntime();
        clearTrackedTimers();

        if (lifecycleAbort) {
            lifecycleAbort.abort();
            lifecycleAbort = null;
        }
        if (headThemeObs) {
            headThemeObs.disconnect();
            headThemeObs = null;
        }
        if (typeof unsubThemeUpdated === 'function') {
            try { unsubThemeUpdated(); } catch { /* ignore */ }
            unsubThemeUpdated = null;
        }
        if (audioCtx) {
            try {
                if (audioCtx.state !== 'closed') {
                    Promise.resolve(audioCtx.close()).catch(() => {});
                }
            } catch { /* ignore */ }
            audioCtx = null;
        }

        document.body?.classList.remove('vcp-leonida-motion-active');
        causticsCv?.remove();
        flightCv?.remove();
        murmurCv?.remove();
        mirrorEl?.remove();
        thinkBadge?.remove();
        speedlineEl?.remove();
        topbarWrap?.remove();
        causticsCv = null;
        flightCv = null;
        murmurCv = null;
        mirrorEl = null;
        thinkBadge = null;
        thinkDots = [];
        speedlineEl = null;
        topbarWrap = null;

        window.VCPFrontendPlugins?.registry?.delete?.(ID);
    }

    observeThemeSignals();
    refreshActivation();

    window.VCPFrontendPlugins?.register(ID, {
        destroy,
        refreshActivation,
        syncMirrorGeometry,
        isActive: () => active,
        hasActiveListeners: () => Boolean(activeEventsAbort),
        getCharFlyerCount: () => charFlyers.length,
        settings: () => ({ ...settings })
    });
})();
