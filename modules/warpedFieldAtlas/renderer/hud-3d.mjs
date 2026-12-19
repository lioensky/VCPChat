// 三维视图单一轻量 Canvas 2D 覆盖层（HUD）：
// 1. 探索模式精密天文台黄道参考椭圆环与中轴微刻度（明暗主题自适应）
// 2. 屏幕空间标签碰撞避让（固定优先级、6 锚位、4px 最小间距、安全区、锚位记忆抑抖）
// 3. 选中暖金星芒双环 / 悬停环 / 星系与航区柔光导引环
// 4. 候选透镜扇形/环形 1–6 编号覆盖层（适配明暗双主题与全部宿主 CSS 变量）

const TAU = Math.PI * 2;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function roundRectPath(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
    ctx.lineTo(x + w, y + h - rad);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
    ctx.lineTo(x + rad, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
    ctx.lineTo(x, y + rad);
    ctx.quadraticCurveTo(x, y, x + rad, y);
    ctx.closePath();
}

export function createHud3D(stage) {
    const doc = stage.ownerDocument;
    const canvas = doc.createElement('canvas');
    canvas.className = 'wa-3d-hud';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.hidden = true;
    stage.append(canvas);

    const anchorMemory = new Map();
    const glowSprites = new Map(); // `${light ? 'L' : 'D'}:${tint}` -> 64x64 offscreen canvas
    const textMeasureCache = new Map(); // `${fontSpec}|${maxW}|${text}` -> { shown, width }
    let reticleCache = null; // { canvas, key }
    let hitLabels = [];
    let hitFan = [];
    let lastSize = { width: 0, height: 0, ratio: 1 };

    function hide() {
        canvas.hidden = true;
        hitLabels = [];
        hitFan = [];
    }

    function clearMemory() {
        anchorMemory.clear();
    }

    function clearTextCache() {
        textMeasureCache.clear();
    }

    function ensureSize(size) {
        if (lastSize.width === size.width && lastSize.height === size.height && lastSize.ratio === size.ratio) return;
        lastSize = { width: size.width, height: size.height, ratio: size.ratio };
        canvas.width = Math.max(1, Math.round(size.width * size.ratio));
        canvas.height = Math.max(1, Math.round(size.height * size.ratio));
        reticleCache = null;
    }

    function getGlowSprite(tint, light) {
        const key = `${light ? 'L' : 'D'}:${tint}`;
        const cached = glowSprites.get(key);
        if (cached !== undefined) return cached;
        const off = doc.createElement('canvas');
        off.width = off.height = 64;
        const octx = off.getContext('2d');
        if (!octx || typeof octx.createRadialGradient !== 'function') {
            glowSprites.set(key, null);
            return null;
        }
        const g = octx.createRadialGradient(32, 32, 0, 32, 32, 32);
        if (!g || typeof g.addColorStop !== 'function') {
            glowSprites.set(key, null);
            return null;
        }
        if (light) {
            g.addColorStop(0, tint);
            g.addColorStop(0.45, tint);
            g.addColorStop(1, 'transparent');
        } else {
            g.addColorStop(0, '#fffdf6');
            g.addColorStop(0.18, tint);
            g.addColorStop(0.52, tint);
            g.addColorStop(1, 'transparent');
        }
        octx.fillStyle = g;
        octx.fillRect(0, 0, 64, 64);
        if (glowSprites.size > 96) glowSprites.clear();
        glowSprites.set(key, off);
        return off;
    }

    function drawStarGlow(ctx, x, y, r, tint, alpha = 0.85, light = false) {
        if (alpha <= 0.01 || r <= 0 || typeof ctx.drawImage !== 'function') return;
        const sprite = getGlowSprite(tint, light);
        if (!sprite) return;
        ctx.save();
        if (!light) ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = alpha * (light ? 0.25 : 0.55);
        ctx.drawImage(sprite, x - r, y - r, r * 2, r * 2);
        ctx.restore();
    }

    // 探索模式天球黄道参考椭圆与水平微刻度：按尺寸+主题离屏缓存，旋转/飞行时 1 次 drawImage 零路径重绘
    function drawCelestialReticle(ctx, size, color) {
        const strokeCol = color.light ? color.line : '#6393c7';
        const key = `${size.width}x${size.height}@${size.ratio}:${color.light ? 'L' : 'D'}:${strokeCol}`;
        if (!reticleCache || reticleCache.key !== key) {
            const off = reticleCache?.canvas || doc.createElement('canvas');
            off.width = Math.max(1, Math.round(size.width * size.ratio));
            off.height = Math.max(1, Math.round(size.height * size.ratio));
            const octx = off.getContext('2d');
            if (octx && typeof octx.ellipse === 'function') {
                octx.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
                octx.clearRect(0, 0, size.width, size.height);
                const w = size.width;
                const h = size.height;
                const cx = w * 0.5;
                const cy = h * 0.5;
                octx.strokeStyle = strokeCol;
                octx.globalAlpha = color.light ? 0.16 : 0.12;
                octx.lineWidth = 0.9;
                for (let i = 0; i < 3; i++) {
                    octx.beginPath();
                    octx.ellipse(cx, cy, w * (0.27 + i * 0.105), h * (0.23 + i * 0.105), -0.22, 0, TAU);
                    octx.stroke();
                }
                octx.fillStyle = strokeCol;
                octx.globalAlpha = 0.18;
                const steps = Math.floor(w / 76);
                for (let i = 1; i < steps; i++) {
                    const len = i % 5 === 0 ? 7 : 3;
                    octx.fillRect(cx + i * 38, cy - len * 0.5, 0.8, len);
                    octx.fillRect(cx - i * 38, cy - len * 0.5, 0.8, len);
                }
            }
            reticleCache = { canvas: off, key };
        }
        if (reticleCache?.canvas && typeof ctx.drawImage === 'function') {
            ctx.drawImage(reticleCache.canvas, 0, 0, size.width, size.height);
        }
    }

    function drawMarker(ctx, x, y, stroke, color, radius = 11, emphasized = false, isExplore = false) {
        ctx.save();
        if (emphasized) {
            if (isExplore) drawStarGlow(ctx, x, y, radius * 1.9, stroke, 0.95, color.light);
            // 内衬暗边防淹没
            ctx.strokeStyle = color.light ? color.ink : '#060c18';
            ctx.globalAlpha = 0.72;
            ctx.lineWidth = 2.8;
            ctx.beginPath();
            ctx.arc(x, y, radius, 0, TAU);
            ctx.stroke();

            ctx.globalAlpha = 0.92;
            ctx.strokeStyle = stroke;
            ctx.lineWidth = 1.35;
            ctx.beginPath();
            ctx.arc(x, y, radius, 0, TAU);
            ctx.stroke();

            // 双向外部天文台分度弧（不靠颜色单独编码已确认态）
            ctx.globalAlpha = 0.75;
            ctx.lineWidth = 1.2;
            ctx.beginPath();
            ctx.arc(x, y, radius + 4.2, -0.88, 0.18);
            ctx.stroke();
            ctx.beginPath();
            ctx.arc(x, y, radius + 4.2, 2.25, 3.35);
            ctx.stroke();

            // 炽亮核心点
            ctx.globalAlpha = 1;
            ctx.fillStyle = color.light ? stroke : '#fff9ea';
            ctx.beginPath();
            ctx.arc(x, y, 2.8, 0, TAU);
            ctx.fill();
        } else {
            if (isExplore) drawStarGlow(ctx, x, y, radius * 1.35, stroke, 0.6, color.light);
            ctx.strokeStyle = stroke;
            ctx.globalAlpha = 0.86;
            ctx.lineWidth = 1.15;
            ctx.beginPath();
            ctx.arc(x, y, radius, 0, TAU);
            ctx.stroke();
        }
        ctx.restore();
    }

    function drawGuideRing(ctx, g, color) {
        if ((g.alpha ?? 0) <= 0.02) return;
        ctx.save();
        if (g.glow) {
            drawStarGlow(ctx, g.x, g.y, g.r * 2.1, g.tint, g.alpha * 0.72, color.light);
        }
        const ra = g.ringAlpha ?? g.alpha * 0.65;
        if (ra > 0.03) {
            ctx.globalAlpha = ra;
            ctx.strokeStyle = g.tint;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.arc(g.x, g.y, g.r, 0.16, TAU - 0.56);
            ctx.stroke();
        }
        ctx.globalAlpha = g.alpha;
        ctx.fillStyle = color.light ? g.tint : '#fff9e8';
        ctx.beginPath();
        ctx.arc(g.x, g.y, 1.6, 0, TAU);
        ctx.fill();
        ctx.restore();
    }

    // 6 锚位碰撞避让（右、左、上、下、右上斜、左下斜），保留 4px 最小间距与顶部/底部安全区。
    function createLabelPlacer(ctx, size, color, fontBody, isExplore) {
        const w = size.width;
        const h = size.height;
        const narrow = w < 620;
        const budget = narrow ? 6 : 12;
        const safeTop = 58;
        const safeBottom = 58;
        const safeSide = 10;
        const minGap = 4;
        const taken = [];
        const nextMemory = new Map();

        function collides(x, y, bw, bh) {
            if (x < safeSide || x + bw > w - safeSide || y < safeTop || y + bh > h - safeBottom) return true;
            for (const [tx, ty, tw, th] of taken) {
                if (x < tx + tw + minGap && x + bw + minGap > tx && y < ty + th + minGap && y + bh + minGap > ty) {
                    return true;
                }
            }
            return false;
        }

        function measureTruncated(fontSpec, rawText, maxW) {
            const cacheKey = `${fontSpec}|${Math.round(maxW)}|${rawText}`;
            const cached = textMeasureCache.get(cacheKey);
            if (cached) return cached;
            ctx.font = fontSpec;
            let width = ctx.measureText(rawText).width;
            let shown = rawText;
            if (width > maxW) {
                let lo = 2, hi = rawText.length;
                while (lo < hi) {
                    const mid = (lo + hi + 1) >> 1;
                    if (ctx.measureText(rawText.slice(0, mid) + '…').width <= maxW) lo = mid;
                    else hi = mid - 1;
                }
                shown = rawText.slice(0, lo) + '…';
                width = ctx.measureText(shown).width;
            }
            const entry = { shown, width };
            if (textMeasureCache.size > 1200) textMeasureCache.clear();
            textMeasureCache.set(cacheKey, entry);
            return entry;
        }

        function place(item) {
            if (!item || !item.text) return false;
            if (!item.force && taken.length >= budget) return false;
            const px = item.x, py = item.y;
            if (px < -10 || px > w + 10 || py < -10 || py > h + 10) return false;

            const fontSize = narrow ? 11 : (item.selectedStyle || item.emphasis ? 12.5 : 12);
            const weight = item.selectedStyle || item.emphasis ? 600 : 450;
            const fontSpec = `${weight} ${fontSize}px ${fontBody}`;
            ctx.font = fontSpec;
            const maxTextW = Math.min(item.maxWidth || (narrow ? 140 : 200), Math.max(60, w - 48));
            const { shown, width: textW } = measureTruncated(fontSpec, String(item.text), maxTextW);
            const padX = 9;
            const bw = Math.ceil(textW) + padX * 2;
            const bh = narrow ? 22 : 24;
            const gap = item.gap ?? (item.selectedStyle ? 17 : 15);

            const slots = [
                [px + gap, py - bh / 2],
                [px - bw - gap, py - bh / 2],
                [px - bw / 2, py - gap - bh],
                [px - bw / 2, py + gap],
                [px + gap * 0.82, py - bh - gap * 0.55],
                [px - bw - gap * 0.82, py + gap * 0.55],
            ];

            const order = [0, 1, 2, 3, 4, 5];
            const prevSlot = item.key != null ? anchorMemory.get(item.key) : undefined;
            if (prevSlot != null && prevSlot >= 0 && prevSlot < 6) {
                order.splice(order.indexOf(prevSlot), 1);
                order.unshift(prevSlot);
            }

            let chosen = null;
            let chosenSlot = -1;
            for (const slotIdx of order) {
                const [cx, cy] = slots[slotIdx];
                if (!collides(cx, cy, bw, bh)) {
                    chosen = [cx, cy, bw, bh];
                    chosenSlot = slotIdx;
                    break;
                }
            }
            if (!chosen) {
                if (!item.force) return false;
                const fx = clamp(px + gap, safeSide, Math.max(safeSide, w - bw - safeSide));
                const fy = clamp(py - bh / 2, safeTop, Math.max(safeTop, h - bh - safeBottom));
                chosen = [fx, fy, bw, bh];
                chosenSlot = 0;
            }

            taken.push(chosen);
            if (item.key != null) nextMemory.set(item.key, chosenSlot);

            const [rx, ry] = chosen;
            const alpha = item.alpha ?? 1;
            const accent = item.accent || color.mark;
            const leadX = clamp(px, rx + 4, rx + bw - 4);
            const leadY = clamp(py, ry + 2, ry + bh - 2);
            const pillRadius = isExplore ? 7 : 4;

            ctx.save();
            // 纤细引线
            ctx.globalAlpha = 0.48 * alpha;
            ctx.strokeStyle = accent;
            ctx.lineWidth = 0.85;
            ctx.beginPath();
            ctx.moveTo(px, py);
            ctx.lineTo(leadX, leadY);
            ctx.stroke();

            // 胶囊底板：探索深色采用深邃星空微透底（选中态暖金底边），浅色与科学模式紧跟宿主主题色
            roundRectPath(ctx, rx, ry, bw, bh, pillRadius);
            if (isExplore && !color.light) {
                ctx.globalAlpha = (item.selectedStyle ? 0.96 : 0.86) * alpha;
                ctx.fillStyle = item.selectedStyle ? '#262018' : '#091426';
                ctx.fill();
                ctx.globalAlpha = (item.selectedStyle ? 0.85 : 0.34) * alpha;
                ctx.lineWidth = item.selectedStyle ? 1.15 : 0.9;
                ctx.strokeStyle = accent;
                ctx.stroke();
            } else {
                ctx.globalAlpha = 0.92 * alpha;
                ctx.fillStyle = item.selectedStyle || item.emphasis ? color.ink1 : color.ink;
                ctx.fill();
                ctx.globalAlpha = (item.selectedStyle || item.emphasis ? 0.92 : 0.55) * alpha;
                ctx.lineWidth = item.selectedStyle ? 1.2 : 1;
                ctx.strokeStyle = item.selectedStyle || item.emphasis ? accent : color.line;
                ctx.stroke();
            }

            // 文字
            ctx.globalAlpha = alpha;
            if (isExplore && !color.light) {
                ctx.fillStyle = item.selectedStyle ? '#ffe3ab' : (item.subtle ? '#c7dbf2' : '#e4efff');
            } else {
                ctx.fillStyle = item.selectedStyle || item.emphasis ? color.text : (item.subtle ? color.text2 : color.text);
            }
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillText(shown, rx + padX, ry + bh / 2 + 0.5);
            ctx.restore();

            if (item.hit) {
                hitLabels.push({ rect: chosen, ...item.hit });
            }
            return true;
        }

        function commit() {
            anchorMemory.clear();
            for (const [k, v] of nextMemory.entries()) anchorMemory.set(k, v);
        }

        return { place, commit, count: () => taken.length };
    }

    function drawCandidateLens(ctx, size, color, fontBody, lensState, isExplore) {
        if (!lensState || !lensState.items?.length) return;
        const w = size.width;
        const h = size.height;
        const ringR = clamp(Math.min(w, h) * 0.168, 54, 102);
        const ax = lensState.anchor?.x ?? w / 2;
        const ay = lensState.anchor?.y ?? h / 2;
        const cx = clamp(ax, ringR + 28, Math.max(ringR + 28, w - ringR - 28));
        const cy = clamp(ay, ringR + 74, Math.max(ringR + 74, h - ringR - 74));
        const darkExplore = isExplore && !color.light;
        const gold = darkExplore ? '#ffdc9b' : color.mark;

        ctx.save();
        // 透镜圆镜底
        ctx.globalAlpha = darkExplore ? 0.84 : (color.light ? 0.88 : 0.84);
        ctx.fillStyle = darkExplore ? '#050c19' : color.ink;
        ctx.beginPath();
        ctx.arc(cx, cy, ringR + 22, 0, TAU);
        ctx.fill();

        ctx.globalAlpha = 0.62;
        ctx.strokeStyle = darkExplore ? '#6d88a8' : color.line;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(cx, cy, ringR + 22, 0, TAU);
        ctx.stroke();

        ctx.globalAlpha = 0.42;
        ctx.beginPath();
        ctx.arc(cx, cy, ringR * 0.54, 0, TAU);
        ctx.stroke();

        // 从真实命中点到透镜圆心的细引线
        ctx.globalAlpha = 0.55;
        ctx.strokeStyle = darkExplore ? '#a8d1f0' : color.mark;
        ctx.lineWidth = 0.95;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(cx, cy);
        ctx.stroke();

        // 透镜中心发光星核
        drawStarGlow(ctx, cx, cy, 24, gold, 0.9, color.light);
        ctx.globalAlpha = 0.92;
        ctx.strokeStyle = gold;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(cx, cy, 6, 0, TAU);
        ctx.stroke();

        const items = lensState.items;
        const n = items.length;
        for (let k = 0; k < n; k++) {
            const item = items[k];
            const theta = -Math.PI / 2 + (TAU * k) / Math.max(1, n);
            const bx = cx + Math.cos(theta) * ringR;
            const by = cy + Math.sin(theta) * ringR;
            const active = lensState.hoverIndex != null && lensState.hoverIndex === item.index;
            const accent = active ? gold : (item.tint || gold);

            ctx.globalAlpha = active ? 0.95 : 0.48;
            ctx.strokeStyle = accent;
            ctx.lineWidth = active ? 1.5 : 0.9;
            ctx.beginPath();
            ctx.moveTo(cx, cy);
            ctx.lineTo(bx, by);
            ctx.stroke();

            ctx.globalAlpha = 0.95;
            ctx.fillStyle = active ? (darkExplore ? '#322819' : color.terra) : (darkExplore ? '#11253a' : color.ink1);
            ctx.beginPath();
            ctx.arc(bx, by, 15, 0, TAU);
            ctx.fill();

            ctx.lineWidth = active ? 1.7 : 1.25;
            ctx.strokeStyle = accent;
            ctx.beginPath();
            ctx.arc(bx, by, 15, 0, TAU);
            ctx.stroke();

            ctx.font = `600 13px ${fontBody}`;
            ctx.fillStyle = active ? (darkExplore ? '#fff3d4' : color.onTerra) : (darkExplore ? '#f2f7ff' : color.text);
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(String(k + 1), bx, by + 0.5);

            hitFan.push({ x: bx, y: by, r: 19, index: item.index, item });
        }

        // 透镜底部状态药丸
        const msg = `${lensState.filteredTotal} 颗候选 · ${lensState.page + 1}/${lensState.totalPages}`;
        ctx.font = `500 11.5px ${fontBody}`;
        const mw = Math.max(134, Math.ceil(ctx.measureText(msg).width) + 24);
        const mh = 25;
        const mx = clamp(cx - mw / 2, 8, Math.max(8, w - mw - 8));
        const my = clamp(cy + ringR + 26, 60, Math.max(60, h - mh - 56));

        ctx.globalAlpha = 0.94;
        roundRectPath(ctx, mx, my, mw, mh, 8);
        ctx.fillStyle = darkExplore ? '#0d1a2e' : color.ink1;
        ctx.fill();
        ctx.strokeStyle = darkExplore ? '#304664' : color.line;
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.globalAlpha = 1;
        ctx.fillStyle = gold;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(msg, mx + mw / 2, my + mh / 2 + 0.5);
        ctx.restore();
    }

    function render({ size, color, fontBody, isExplore = false, guides = [], markers = [], labels = [], lens = null, hoverBadge = null }) {
        canvas.hidden = false;
        ensureSize(size);
        hitLabels = [];
        hitFan = [];

        const ctx = canvas.getContext('2d');
        if (!ctx) return { labelCount: 0, fanCount: 0 };
        ctx.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
        ctx.clearRect(0, 0, size.width, size.height);

        // 0. 探索模式天文台天球椭圆参考环与微刻度
        if (isExplore) {
            drawCelestialReticle(ctx, size, color);
        }

        // 1. 星系 / 航区柔光导引环
        for (const g of guides) {
            drawGuideRing(ctx, g, color);
        }

        // 2. 节点标记（选中暖金星芒双环、悬停/关系预览环）
        for (const m of markers) {
            drawMarker(ctx, m.x, m.y, m.stroke, color, m.r, m.emphasized, isExplore);
        }

        // 3. 候选透镜覆盖层
        if (lens && lens.items?.length) {
            drawCandidateLens(ctx, size, color, fontBody, lens, isExplore);
            return { labelCount: 0, fanCount: hitFan.length };
        }

        // 4. 屏幕空间标签碰撞避让
        const placer = createLabelPlacer(ctx, size, color, fontBody, isExplore);
        for (const item of labels) {
            placer.place(item);
        }
        placer.commit();

        // 5. 多点悬停胶囊提示
        if (hoverBadge && hoverBadge.total > 1) {
            const darkExplore = isExplore && !color.light;
            const text = `${hoverBadge.total} 颗 · 点开透镜`;
            ctx.save();
            ctx.font = `500 11.5px ${fontBody}`;
            const bw = Math.ceil(ctx.measureText(text).width) + 20;
            const bh = 24;
            const bx = clamp(hoverBadge.x + 15, 8, Math.max(8, size.width - bw - 8));
            const by = clamp(hoverBadge.y - 36, 58, Math.max(58, size.height - bh - 58));
            roundRectPath(ctx, bx, by, bw, bh, isExplore ? 7 : 4);
            ctx.fillStyle = darkExplore ? '#0e1d34' : color.ink1;
            ctx.globalAlpha = 0.94;
            ctx.fill();
            ctx.strokeStyle = darkExplore ? '#5b7699' : color.mark;
            ctx.lineWidth = 1;
            ctx.stroke();
            ctx.globalAlpha = 1;
            ctx.fillStyle = darkExplore ? '#ffdc9b' : color.mark;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(text, bx + bw / 2, by + bh / 2 + 0.5);
            ctx.restore();
        }

        return { labelCount: hitLabels.length, fanCount: hitFan.length };
    }

    function pickLabel(x, y) {
        for (const entry of hitLabels) {
            const [rx, ry, rw, rh] = entry.rect;
            if (x >= rx && x <= rx + rw && y >= ry && y <= ry + rh) return entry;
        }
        return null;
    }

    function pickFan(x, y) {
        for (const entry of hitFan) {
            if (Math.hypot(x - entry.x, y - entry.y) <= entry.r) return entry;
        }
        return null;
    }

    function dispose() {
        hide();
        anchorMemory.clear();
        glowSprites.clear();
        textMeasureCache.clear();
        reticleCache = null;
        canvas.remove();
    }

    return {
        canvas,
        render,
        hide,
        clearMemory,
        clearTextCache,
        pickLabel,
        pickFan,
        inspect: () => ({
            labels: hitLabels.length,
            fan: hitFan.map(f => ({ x: f.x, y: f.y, index: f.index })),
        }),
        dispose,
    };
}
