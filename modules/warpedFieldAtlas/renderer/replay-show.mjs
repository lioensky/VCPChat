// 检索回放的画法：每一步里各种变化的节拍，以及画在场图上的点、连线和开场的能量条。
// 这里的时间都是展示用的归一化进度（0–1），不是引擎里测到的耗时；动画不改动任何数值和名次。
// 颜色全部取自 mountAtlas 交来的 color（与场图自己画图用的是同一份，随主题更换），这里不写死颜色。
import { stageDef } from './replay-stages.mjs';

const clamp = n => Math.min(1, Math.max(0, n));
const ramp = (t, a, b) => clamp((t - a) / (b - a));
const easeOut = t => 1 - (1 - t) ** 3;
const easeInOut = t => (t < .5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2);

export function beatMs(key, slow = false) {
    const ms = stageDef(key).beatMs ?? 6000;
    return Math.round(ms * (slow ? 1.4 : 1));
}

/** 一步之内各种变化的进度。reduced（系统要求减少动态效果）时全部直接到位。 */
export function cue(key, t, reduced = false) {
    const p = reduced ? 1 : clamp(t);
    const round = key === 'round';
    return {
        iris: easeOut(ramp(p, 0, .28)),
        cut: easeInOut(ramp(p, .10, .44)),
        // 精算没有逐步记录时，片段是一起亮的：放慢、慢起慢停，不让它们一下子冒出来。
        points: key === 'exact' || key === 'coarse' ? easeInOut(ramp(p, .06, .78)) : easeOut(ramp(p, key === 'recall' ? .26 : .10, .60)),
        // 粗筛和精算的推进用慢起慢停、铺满大半个步长：前快后慢的话片段会在开头一拥而上。
        travel: round ? easeInOut(ramp(p, .14, .46)) : (key === 'coarse' || key === 'exact') ? easeInOut(ramp(p, .08, .84)) : easeOut(ramp(p, .16, .74)),
        arrive: easeOut(ramp(p, round ? .46 : .72, round ? .74 : .86)),
        close: easeInOut(ramp(p, .55, .90)),
        p,
        reduced,
    };
}

export function evidenceStyle(stage, row) {
    if (!stage || !row) return { hollow: false, light: 1 };
    if (stage.key === 'exact') {
        const hollow = row.exactKind === 'radial_bound' || row.exactKind === 'distance_bound'
            || row.exactKind === 'vector_unavailable';
        return { hollow, light: hollow ? .63 : 1 };
    }
    const rank = stage.key === 'rank' ? row.rank : stage.key === 'recall' ? row.recall : null;
    return { hollow: false, light: rank ? .4 + .6 / Math.sqrt(rank) : 1 };
}

export function exactState(exactTrace, timing) {
    if (!exactTrace?.verified || !exactTrace.steps?.length) {
        return { verified: false, count: null, activeIds: null, threshold: null };
    }
    const total = exactTrace.steps.length;
    const count = timing.reduced ? total : Math.max(1, Math.min(total, Math.ceil(timing.travel * total)));
    const activeIds = new Set();
    let threshold = null;
    for (let i = 0; i < count; i++) {
        activeIds.add(exactTrace.steps[i].id);
        threshold = exactTrace.steps[i].threshold;
    }
    // 每个片段轮到它时渐亮，不是一下子跳出来：前后几个片段的亮起互相重叠。
    const fade = new Map();
    const position = timing.reduced ? total : timing.travel * total;
    const window = Math.max(1.5, total * .07);
    for (let i = 0; i < total; i++) {
        const amount = timing.reduced ? 1 : easeOut(clamp((position - i) / window));
        if (amount > 0) fade.set(exactTrace.steps[i].id, amount);
    }
    return { verified: true, count, activeIds, threshold, fade };
}

/** 右栏那一行“距离推进 / 当前门槛 / 召回边界”的读数；这一步没有可读的距离时是 null。 */
export function sweepLevel(stage, timing, ceiling, cutoff) {
    if (!stage) return null;
    if (stage.key === 'coarse') return Number.isFinite(ceiling) ? ceiling * timing.travel : null;
    if (stage.key === 'exact') return exactState(stage.exactTrace, timing).threshold;
    if (stage.key === 'recall' && Number.isFinite(cutoff)) return cutoff;
    return null;
}

export function coarseMix(distance, ceiling, timing) {
    if (timing.reduced || timing.travel === 1) return 1;
    if (!Number.isFinite(distance) || !Number.isFinite(ceiling)) return timing.points;
    const arrival = ceiling > 0 ? distance / ceiling : 0;
    return easeOut(ramp(timing.travel, arrival, arrival + .045));
}

/**
 * 开场（查询准备）这一步的进度。记录里有残差金字塔时逐层演：每层的能量条扣去一段、这一层的标签亮起；
 * 没有金字塔时只让起点标签渐亮。
 */
export function openingCue(progress, reduced, pyramid = null) {
    const p = reduced ? 1 : clamp(progress);
    const levels = Array.isArray(pyramid?.levels) && pyramid.levels.length ? pyramid.levels : null;
    const alpha = reduced ? 0 : 1 - easeInOut(ramp(p, .86, .98));

    if (!levels) {
        return {
            mode: 'plain', alpha, layers: [],
            landed: easeOut(ramp(p, .50, .78)) === 1,
            seedAlpha: reduced ? 1 : easeOut(ramp(p, .72, .86)),
        };
    }

    const introEnd = .12;
    const peelEnd = .82;
    const span = (peelEnd - introEnd) / levels.length;
    const barFill = easeOut(ramp(p, .02, introEnd));
    let barRatio = barFill;
    let activeIdx = -1;
    const layers = levels.map((lv, idx) => {
        const start = introEnd + idx * span;
        const local = ramp(p, start, start + span);
        const peel = easeInOut(ramp(local, 0, .58));
        const flow = easeOut(ramp(local, .12, .78));
        const settle = easeOut(ramp(local, .56, .95));
        const prevRatio = idx === 0 ? 1 : clamp(levels[idx - 1].residualEnergyRatio ?? (1 - (levels[idx - 1].energyExplained ?? 0)));
        const nextRatio = clamp(lv.residualEnergyRatio ?? Math.max(0, prevRatio - (lv.energyExplained ?? 0)));
        if (local > 0) {
            activeIdx = idx;
            barRatio = prevRatio + (nextRatio - prevRatio) * peel;
        }
        return {
            level: lv.level ?? idx,
            energyExplained: lv.energyExplained ?? Math.max(0, prevRatio - nextRatio),
            residualEnergyRatio: nextRatio,
            prevRatio,
            peel,
            flow,
            settle,
            tags: lv.tags ?? [],
        };
    });

    const gate = easeOut(ramp(p, peelEnd, .88));
    let title;
    if (p < introEnd) {
        title = '查询向量就绪';
    } else if (p < peelEnd && activeIdx >= 0) {
        const cur = layers[activeIdx];
        const expPct = Math.round((cur.energyExplained ?? 0) * 1000) / 10;
        const resPct = Math.round((cur.residualEnergyRatio ?? 0) * 1000) / 10;
        title = `残差剥离 第 ${activeIdx + 1}/${levels.length} 层 · 解释 ${expPct}% · 剩余 ${resPct}%`;
    } else {
        title = '门控筛起点';
    }

    // 入选起点的标签随它那一层落定而亮起并留下；没有入选的先亮，过门控时淡出。
    const seedAlphaMap = new Map();
    const peeledAlphaMap = new Map();
    for (const layer of layers) {
        for (const t of layer.tags) {
            const arrive = reduced ? 1 : layer.settle;
            if (t.seed) {
                seedAlphaMap.set(t.id, Math.max(seedAlphaMap.get(t.id) ?? 0, arrive));
            } else {
                const fade = reduced ? 0 : arrive * (1 - gate);
                peeledAlphaMap.set(t.id, Math.max(peeledAlphaMap.get(t.id) ?? 0, fade));
            }
        }
    }

    return {
        mode: 'pyramid',
        title,
        alpha,
        landed: p >= peelEnd || reduced,
        seedAlpha: reduced ? 1 : easeOut(ramp(p, peelEnd * .8, .88)),
        seedAlphaMap,
        peeledAlphaMap,
        layers,
        barRatio: p < introEnd ? barFill : barRatio,
        gate,
    };
}

function dot(ctx, x, y, size, fill, alpha, hollow = false) {
    if (alpha <= 0) return;
    ctx.globalAlpha = clamp(alpha);
    ctx.beginPath();
    ctx.arc(x, y, size, 0, 2 * Math.PI);
    if (hollow) { ctx.strokeStyle = fill; ctx.lineWidth = 1.25; ctx.stroke(); }
    else { ctx.fillStyle = fill; ctx.fill(); }
}

/** 一团向外淡出的光。clear(color) 给出同一颜色的全透明写法：直接渐变到 transparent 在浅色底上会带出一圈灰。 */
function glow(ctx, x, y, size, color, alpha, clear) {
    if (alpha <= 0) return;
    const gradient = ctx.createRadialGradient(x, y, 0, x, y, size);
    gradient.addColorStop(0, color);
    gradient.addColorStop(1, clear(color));
    dot(ctx, x, y, size, gradient, alpha);
}

/** 当前追踪的片段：一个细圈加四向短刻线，垫一道底色与周围的点隔开。它标的是“选中”，不是又一种得分。 */
function trackingMark(ctx, x, y, color, radius = 9.5) {
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.lineWidth = 3.2;
    ctx.strokeStyle = color.ink;
    ctx.stroke();
    ctx.lineWidth = 1.25;
    ctx.strokeStyle = color.text;
    ctx.stroke();
    const inner = radius + 0.5;
    const outer = radius + 3.2;
    ctx.beginPath();
    ctx.moveTo(x, y - inner); ctx.lineTo(x, y - outer);
    ctx.moveTo(x, y + inner); ctx.lineTo(x, y + outer);
    ctx.moveTo(x - inner, y); ctx.lineTo(x - outer, y);
    ctx.moveTo(x + inner, y); ctx.lineTo(x + outer, y);
    ctx.lineWidth = 2.6;
    ctx.strokeStyle = color.ink;
    ctx.stroke();
    ctx.lineWidth = 1.2;
    ctx.strokeStyle = color.mark;
    ctx.stroke();
    ctx.restore();
}

function paintOpening(ctx, opening, position, color, view) {
    if (!opening?.alpha || opening.mode !== 'pyramid' || !view) return;
    const width = Math.min(300, view.width * .48);
    const left = (view.width - width) / 2;
    const barY = 71;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.font = view.font(13, 600);
    ctx.globalAlpha = opening.alpha;
    ctx.fillStyle = color.text;
    ctx.fillText(opening.title, view.width / 2, 55, Math.max(1, view.width - 32));

    // 能量条：整条是查询向量的能量，每一层扣去的那一段先亮一下再让给下一层。
    ctx.globalAlpha = .35 * opening.alpha;
    ctx.fillStyle = color.lineSoft ?? color.line;
    ctx.fillRect(left, barY, width, 5);
    ctx.globalAlpha = .88 * opening.alpha;
    ctx.fillStyle = color.text;
    ctx.fillRect(left, barY, opening.barRatio * width, 5);

    const active = opening.layers.findLast(layer => layer.flow > 0);
    for (const layer of opening.layers) {
        if (layer.flow <= 0) continue;
        const removed = Math.max(0, layer.prevRatio - layer.residualEnergyRatio) * layer.peel;
        ctx.globalAlpha = (layer === active ? .94 : .42) * opening.alpha;
        ctx.fillStyle = color.mark;
        ctx.fillRect(left + width * (layer.prevRatio - removed), barY, width * removed, 5);
    }
    if (active) {
        // 正在剥离的这一层的标签：空心点，大小按它在这一层的贡献。
        const max = Math.max(...active.tags.map(tag => tag.contribution ?? 0), 0);
        for (const tag of active.tags) {
            const point = position(tag.id);
            if (!point || max <= 0 || !(tag.contribution > 0)) continue;
            const weight = clamp(tag.contribution / max);
            dot(ctx, ...point, 6 + weight * 9, color.mark,
                opening.alpha * active.flow * (1 - opening.gate) * .55, true);
        }
    }
    ctx.globalAlpha = 1;
}

/**
 * mountAtlas 画回放用的底图时叫这个函数两次：layer 为 'edges' 画连线，'points' 画点和开场。
 * frame 是播放器这一帧交来的内容；position(id) 给出节点在画面上的位置（不在底图上的返回 null）；
 * view 是 { width, height, font, light, clear }，light 表示当前是浅色底。
 */
export function paintShow(ctx, frame, position, color, layer, view = null) {
    const { to, points, selected, timing, trails, queryAnchor } = frame;
    const clear = view?.clear ?? (() => 'transparent');
    if (layer === 'edges') {
        // 连线的画法：
        //   线是弧线（来回两个方向各弯一边，不会叠在一起）；第一次连上时沿弧线“长”出来，强的先走；
        //   连上以后线常驻，每隔一阵有一道柔和的光脉冲从发出方滑到接收方：头亮尾淡、慢起慢停，
        //   到达时接收方泛一下光。脉冲只表示“这条边上有能量流过”，节拍不对应引擎里的时间。
        const flowMax = frame.flowMax > 0 ? frame.flowMax : null;
        const clock = frame.flowClock;
        const p = timing.p ?? 1;
        const SAMPLES = 28;
        const shareOf = flow => (flowMax && Number.isFinite(flow) ? Math.sqrt(Math.min(1, flow / flowMax)) : .5);
        function arc([id, target]) {
            const a = position(id), b = position(target);
            if (!a || !b) return null;
            const dx = b[0] - a[0], dy = b[1] - a[1];
            const length = Math.hypot(dx, dy);
            if (length < 2) return null;
            const bend = Math.min(60, length * .16);
            const cx = (a[0] + b[0]) / 2 - dy / length * bend, cy = (a[1] + b[1]) / 2 + dx / length * bend;
            const at = t => {
                const u = 1 - t;
                return [u * u * a[0] + 2 * u * t * cx + t * t * b[0], u * u * a[1] + 2 * u * t * cy + t * t * b[1]];
            };
            return { at, length, b };
        }
        function span(curve, from, until, width, style, alpha, dash = null) {
            if (until <= from || alpha <= 0) return;
            ctx.globalAlpha = clamp(alpha);
            ctx.strokeStyle = style;
            ctx.lineWidth = width;
            ctx.lineCap = 'round';
            ctx.setLineDash(dash ?? []);
            ctx.beginPath();
            const steps = Math.max(2, Math.ceil(SAMPLES * (until - from)));
            for (let k = 0; k <= steps; k++) {
                const [x, y] = curve.at(from + (until - from) * k / steps);
                if (k) ctx.lineTo(x, y); else ctx.moveTo(x, y);
            }
            ctx.stroke();
            ctx.setLineDash([]);
        }
        // 一道脉冲：head 是头的位置（0–1），尾巴往后渐淡；外面一层宽而淡的光晕，里面一条细而亮的芯。
        function pulse(curve, head, tail, width, strength) {
            if (strength <= 0) return;
            const pieces = 7;
            const start = Math.max(0, head - tail);
            for (let k = 0; k < pieces; k++) {
                const from = start + (head - start) * k / pieces, until = start + (head - start) * (k + 1) / pieces;
                const rise = ((k + 1) / pieces) ** 1.8;
                span(curve, from, until, width * 3.4, color.mark, strength * rise * .16);
                span(curve, from, until, width * 1.15, color.mark, strength * rise * .8);
            }
            span(curve, Math.max(start, head - tail * .22), head, Math.max(.9, width * .5), color.text, strength * .85);
            const [x, y] = curve.at(head);
            glow(ctx, x, y, 5 + width * 2.6, color.mark, strength * .5, clear);
        }
        // 到达：接收方泛一下光。不画扩散的圆环：这张图里圆环表示半径。
        function ripple(curve, amount, strength) {
            if (amount <= 0 || amount >= 1 || strength <= 0) return;
            glow(ctx, curve.b[0], curve.b[1], 10 + 12 * easeOut(amount), color.mark, strength * (1 - amount) ** 1.4 * .5, clear);
        }
        function rest(pair, strength) {
            const curve = arc(pair);
            if (!curve) return;
            const share = shareOf(pair[2]);
            const width = flowMax ? .7 + 2.1 * share : 1.1;
            span(curve, 0, 1, width, color.mark, strength * (flowMax ? .34 : .16), pair[3] ? [5, 5] : null);
            if (timing.reduced || clock == null || curve.length < 14) return;
            // 每条线自己的节拍错开，强的线脉冲更亮；一个周期里前六成在路上，之后是泛光和停顿。
            const seed = ((pair[0] * 31 + pair[1] * 17) % 97) / 97;
            const u = (clock / (3600 + 9 * curve.length) + seed) % 1;
            const travel = u / .6;
            if (travel < 1) {
                const head = easeInOut(travel);
                const edge = Math.sin(Math.PI * travel) ** .5;
                pulse(curve, head, .22, width, strength * edge * (.45 + .55 * share));
            } else {
                ripple(curve, (u - .6) / .25, strength * (.4 + .6 * share));
            }
        }
        // 深色底上叠加发亮；浅色底上叠加只会发白看不见，照常覆盖。
        const previous = ctx.globalCompositeOperation;
        if (!view?.light) ctx.globalCompositeOperation = 'lighter';
        for (const pair of trails) rest(pair, 1);
        // 这一步新连上的线：按能量从强到弱依次长出来，每条有自己的起跑时间。
        const fresh = to?.edges ?? [];
        fresh.forEach((pair, order) => {
            const begin = .12 + .30 * (fresh.length > 1 ? order / (fresh.length - 1) : 0);
            const raw = timing.reduced ? 1 : ramp(p, begin, begin + .30);
            if (raw >= 1) { rest(pair, 1); return; }
            const curve = arc(pair);
            if (!curve || raw <= 0) return;
            const grow = easeInOut(raw);
            const width = flowMax ? .7 + 2.1 * shareOf(pair[2]) : 1.4;
            span(curve, 0, grow, width, color.mark, .34, pair[3] ? [5, 5] : null);
            pulse(curve, grow, .3, width + .4, 1);
        });
        ctx.globalCompositeOperation = previous;
        ctx.globalAlpha = 1;
        return;
    }

    paintOpening(ctx, frame.opening, position, color, view);
    const query = queryAnchor == null ? null : position(queryAnchor);
    if (query) {
        glow(ctx, ...query, 14, color.text, .35, clear);
        dot(ctx, ...query, 6, color.text, 1, true);
    }
    // 视线引导：每一步开头，这一步新出现的点（没有就是这一步的全部点）自己泛一下光再收回去。
    // 不画圆环：这张图里圆环表示半径，拿来做引导会被读成数据。
    const lead = frame.focus && !timing.reduced ? timing.p ?? 1 : 1;
    if (lead < .5) {
        const wanted = to?.arrivals?.length ? to.arrivals : to?.points ?? [];
        const bloom = Math.sin(Math.PI * ramp(lead, 0, .5)) ** .8;
        const size = wanted.length > 24 ? 13 : 24;
        for (const id of wanted) {
            const spot = position(id);
            if (spot) glow(ctx, spot[0], spot[1], size, color.mark, bloom * (wanted.length > 24 ? .3 : .42), clear);
        }
        ctx.globalAlpha = 1;
    }
    const hits = to?.key === 'hits' ? new Set(to.points) : null;
    const settle = timing?.close ?? 1;
    const clock = frame.flowClock;
    const wake = frame.dockWake ?? 0;
    for (const [id, { solid, hollow }] of points) {
        const point = position(id);
        if (!point || Math.max(solid, hollow) <= 0) continue;
        const [x, y] = point;
        // 只有留到最后的命中才加一个芯；正在淡出的候选保持原来的样子。
        const accent = hits?.has(id) ? settle : 0;
        const exact = to?.key === 'exact';
        const lift = Math.max(accent, wake * .85);
        // 标签场：点的大小按能量（面积正比于能量，相对这次查询里最高的标签）。
        const energy = frame.energy?.get(id);
        const base = energy == null ? (exact ? 3.3 : 3.8) : 2.2 + 6.4 * Math.sqrt(energy);
        // 点亮起来时从小长到位；带能量的标签光晕缓慢起伏。
        const grown = .55 + .45 * easeOut(clamp(solid));
        const breath = energy == null || clock == null || timing.reduced ? 1 : 1 + .12 * Math.sin(clock / 1250 + id * 1.7);
        glow(ctx, x, y, ((energy == null ? 10 : base * 2.8) + 6 * lift) * breath, color.mark, solid * (.26 + .32 * lift), clear);
        dot(ctx, x, y, (base + .9 * lift) * grown, color.mark, solid);
        dot(ctx, x, y, 1.45, color.text, solid * lift * .9);
        dot(ctx, x, y, 4.7, color.mark, hollow, true);
    }
    const tracked = selected == null ? null : position(selected);
    if (tracked) trackingMark(ctx, ...tracked, color);
}
