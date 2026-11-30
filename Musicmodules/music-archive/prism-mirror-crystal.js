// Musicmodules/music-archive/prism-mirror-crystal.js
// 「晶簇水镜」（Prism Mirror）Live2D 多部件物理引擎 + 3D 倾斜星环解构轨道 + 切割红宝石按钮 + 双弦声纹丝带。
// - 主台模式（orbitBlend = 0）：28 枚放射冰晶柱 + 绯红宝石核 + 古金圣匣丝线 + 4 条摆动金珠链按不同 Z 深度
//   独立呼吸、弹簧视差、悬停微绽与音频谐振，真正拥有 Live2D 般的部件分离动效。
// - 星环解构模式（orbitBlend → 1，03 歌单典藏）：外围冰晶柱丝滑飞离中央红宝石，在 3D 倾斜椭圆星轨上展开为
//   7 枚可交互典藏晶石（01–07）；未选中晶石褪为淡雅素墨冰晶，选中晶石绽放冰青樱粉流彩，
//   并由中央红宝石直连一道实时音频脉动的绯红金丝波形弦！
(function (global) {
    'use strict';

    const FALLBACK = {
        TAU: Math.PI * 2,
        isLight: () => typeof document !== 'undefined' && document.body?.classList?.contains('light-theme'),
        strokeTapered() {},
        tracePoly() {},
        drawDiamond() {},
        drawStarFlare() {},
        drawBurstCore() {},
        BURST_F: [284, 456],
        getPalette: () => ({}),
        buildLive2DSprites: () => ({ prisms: [], ruby: null, filigree: null }),
        buildCelestialBackdropSvg: () => ''
    };

    const getS = () => global.MusicPrismSprites || FALLBACK;

    // 7 个 3D 倾斜星环轨道槽位（对应 7 枚主要冰晶柱索引，均匀环布于倾斜星轨上，01 位于左前黄金视觉位）
    const ORBIT_SLOTS = [
        { prismIdx: 3, angle: 2.74, tag: '01' }, // 左前黄金主位（最宽的一枚）
        { prismIdx: 6, angle: 3.36, tag: '02' }, // 左侧中位
        { prismIdx: 0, angle: 4.02, tag: '03' }, // 左上远位
        { prismIdx: 2, angle: 4.82, tag: '04' }, // 正顶远位
        { prismIdx: 4, angle: 5.58, tag: '05' }, // 右上远位
        { prismIdx: 7, angle: 0.22, tag: '06' }, // 右侧中位
        { prismIdx: 14, angle: 1.04, tag: '07' }  // 右下近位
    ];

    const STAGE_W = 680;
    const STAGE_H = 680;
    const CX = 340;
    const CY = 340;
    // 将原 560×660 晶簇坐标精准居中映射到 680×680 舞台中心
    const ART_OFF_X = CX - 280; // +60
    const ART_OFF_Y = CY - 328; // +12
    const HERO_H = 580; // 悬浮长剑在镜面页的绘制高度（舞台 px），星环页再收小
    const HERO_ANCHOR_Y = 0.58; // 剑身上与原晶核位置重合的相对高度
    const HERO_RUBY_Y = 0.1901; // 原画里护手红宝石中心的相对高度

    // 3D 倾斜椭圆星环参数（留出充足左右画幅呼吸感，确保 01–07 标签零贴边）
    const ORBIT_RX = 222;
    const ORBIT_RY = 144;
    const ORBIT_TILT = -0.35; // ≈ -20° 优雅斜仰角
    const COS_T = Math.cos(ORBIT_TILT);
    const SIN_T = Math.sin(ORBIT_TILT);

    const projectOrbit = (angle, radiusScale = 1) => {
        const lx = Math.cos(angle) * ORBIT_RX * radiusScale;
        const ly = Math.sin(angle) * ORBIT_RY * radiusScale;
        const x = CX + lx * COS_T - ly * SIN_T;
        const y = CY + lx * SIN_T + ly * COS_T;
        const depth = Math.sin(angle); // -1 远端上方，+1 近端下方
        return { x, y, depth };
    };

    // 星环拖拽：屏幕归一化坐标 → 星轨角（逆投影到未倾斜的椭圆平面）
    const ORBIT_FRONT_ANGLE = ORBIT_SLOTS[0].angle;
    const orbitAngleAt = (normX, normY) => {
        const dx = normX * STAGE_W - CX;
        const dy = normY * STAGE_H - CY;
        const lx = dx * COS_T + dy * SIN_T;
        const ly = -dx * SIN_T + dy * COS_T;
        return Math.atan2(ly / ORBIT_RY, lx / ORBIT_RX);
    };
    const wrapPi = (a) => {
        const t = Math.PI * 2;
        let r = (a + Math.PI) % t;
        if (r < 0) r += t;
        return r - Math.PI;
    };
    // 让第 slot 枚冰晶转到前位（01 黄金位）所需的最短转角
    const spinDeltaToFront = (slot, spin) => {
        const s = ORBIT_SLOTS[slot];
        return s ? wrapPi(ORBIT_FRONT_ANGLE - (s.angle + spin)) : 0;
    };

    const drawEllipticalOrbitRing = (ctx, rx, ry, rotRad, startA, endA, stroke, lw, dash = []) => {
        ctx.save();
        ctx.translate(CX, CY);
        ctx.rotate(rotRad);
        ctx.beginPath();
        ctx.ellipse(0, 0, rx, ry, 0, startA, endA);
        ctx.strokeStyle = stroke;
        ctx.lineWidth = lw;
        ctx.setLineDash(dash);
        ctx.stroke();
        ctx.restore();
    };

    // 绘制中央红宝石直连选中星环晶石的「实时音频脉动绯红波形弦」
    const drawWaveformTether = (ctx, x1, y1, x2, y2, time, energy, playing, spectrum, pal, alpha) => {
        if (alpha <= 0.01) return;
        const dx = x2 - x1;
        const dy = y2 - y1;
        const dist = Math.hypot(dx, dy);
        if (dist < 10) return;
        const nx = -dy / dist;
        const ny = dx / dist;
        const steps = 36;
        const specLen = spectrum && spectrum.length ? spectrum.length : 0;

        ctx.save();
        ctx.globalAlpha = alpha;
        // 底层极细直线导轨
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.strokeStyle = pal.ringGold;
        ctx.lineWidth = 0.6;
        ctx.setLineDash([3, 5]);
        ctx.stroke();
        ctx.setLineDash([]);

        // 实时跳动锯齿/谐波绯红丝弦
        // 浓淡写进色标、描边时画笔不透明：带画笔透明度的渐变描边是另一段着色器，第一次进星环要现场编译
        const hx = Math.round(alpha * 255).toString(16).padStart(2, '0');
        const grad = ctx.createLinearGradient(x1, y1, x2, y2);
        grad.addColorStop(0, pal.ruby + hx);
        grad.addColorStop(0.55, pal.ruby + hx);
        grad.addColorStop(1, pal.gold + hx);

        ctx.beginPath();
        for (let i = 0; i <= steps; i += 1) {
            const t = i / steps;
            const env = Math.sin(t * Math.PI);
            let amp = 4.5 + (playing ? energy * 10.5 : 1.8);
            if (playing && specLen) {
                const raw = Number(spectrum[(i * 2) % specLen]) || 0;
                const norm = Math.min(1, raw > 1.5 ? raw / 255 : raw);
                amp = 3.5 + norm * 14.5;
            }
            const zigzag = (i % 2 === 0 ? 1 : -1) * (0.48 + 0.52 * Math.sin(t * 22 - time * (playing ? 7.5 : 3.2)));
            const offset = zigzag * amp * env;
            const px = x1 + dx * t + nx * offset;
            const py = y1 + dy * t + ny * offset;
            if (i === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
        }
        ctx.strokeStyle = grad;
        ctx.lineWidth = 1.15;
        ctx.lineJoin = 'round';
        ctx.globalAlpha = 1;
        ctx.stroke();
        ctx.globalAlpha = alpha;

        // 弦端光珠
        const S = getS();
        S.drawDiamond(ctx, x2, y2, 3.6, 3.6, pal.ruby, pal.goldHi, 0.7);
        ctx.restore();
    };

    // ---------- 主晶簇 & 3D 倾斜星环 Live2D 实时舞台控制器 ----------
    const createCrystalStageCanvas = (canvas) => {
        if (!canvas || typeof canvas.getContext !== 'function') {
            return { render() {}, hitTestOrbit: () => null, getOrbitScreenPos: () => null, destroy() {} };
        }
        const ctx = canvas.getContext('2d');
        let cachedLight = null;
        let sprites = null;
        let glintCtx = null;
        let lastOrbitBlend = 0;
        let lastSlotPositions = [];

        // Live2D 独立弹簧滞后状态（让古金圣匣与红宝石有真实的惯性迟滞感）
        let cageLagX = 0;
        let cageLagY = 0;
        let bloomSmooth = 0;
        // 节拍瞬态：能量冲过慢均值的那一下才算一拍，记下最近十几帧，好让它沿晶柱由短到长传出去
        let beatAvg = 0;
        let kick = 0;
        let kickN = 0;
        let kickAt = 0;
        const kickLog = new Float32Array(16);
        const kickOf = (p) => kickLog[(kickAt - ((p.len || 150) * 0.024 | 0)) & 15];

        // 迸出的碎晶与尘钻：沿放射方向散在晶尖之外，[方向角°, 离焦点距离, 大小, 种类]
        const shards = [
            [-22, 362, 9, 'ice'], [-8, 300, 5, 'ruby'], [14, 300, 6, 'blush'], [27, 342, 8, 'ice'], [40, 310, 5, 'gold'],
            [52, 348, 10, 'ice'], [62, 250, 6, 'ruby'], [80, 232, 9, 'blush'], [92, 318, 5, 'gold'], [104, 320, 7, 'ice'],
            [133, 170, 7, 'ice'], [150, 140, 5, 'gold'], [-36, 300, 7, 'blush'], [-48, 268, 10, 'ice'], [-56, 330, 5, 'ruby'],
            [-68, 290, 6, 'blush'], [-78, 300, 8, 'ice'], [-90, 250, 5, 'gold'], [-101, 266, 7, 'blush'], [-128, 206, 8, 'ice'],
            [-146, 150, 5, 'ink'], [112, 292, 8, 'ice'], [121, 236, 5, 'ruby'], [-113, 304, 9, 'ice'], [-121, 246, 6, 'gold'],
            [141, 166, 6, 'blush'], [-138, 172, 7, 'blush'], [97, 332, 6, 'blush'], [-95, 296, 7, 'ice'], [70, 332, 6, 'ice']
        ].map(([deg, r, s, kind], i) => {
            const a = deg * Math.PI / 180;
            return { dx: Math.sin(a), dy: -Math.cos(a), r, s, ang: a + ((i * 7) % 5 - 2) * 0.13, spd: 0.8 + (i % 5) * 0.09, ph: i * 1.3, kind };
        });

        // 画布按 STAGE_W 逻辑尺寸画、由样式缩放；窄窗下缩得太小时把星环标签字号反向放大，保证屏幕上至少约 9px 可读
        let labelBoost = 1;
        let boostAt = 0;
        let shownW = 0;
        const refreshLabelBoost = () => {
            const now = global.performance?.now?.() || Date.now();
            if (now - boostAt < 600) return;
            boostAt = now;
            const shown = canvas.getBoundingClientRect?.().width || 0;
            shownW = shown;
            labelBoost = shown > 0 ? Math.max(1, Math.min(1.9, (STAGE_W * 0.9) / shown)) : 1;
        };

        const ensureSize = () => {
            refreshLabelBoost();
            // 位图只做到屏幕上实际显示的像素数（0.25 档），高分屏不再整张舞台画 2 倍
            const sys = Math.min(2, global.devicePixelRatio || 1);
            const fit = shownW > 0 ? Math.ceil((sys * shownW / STAGE_W) * 4) / 4 : sys;
            const dpr = Math.max(1, Math.min(sys, fit));
            const tw = Math.round(STAGE_W * dpr);
            const th = Math.round(STAGE_H * dpr);
            if (canvas.width !== tw || canvas.height !== th) {
                canvas.width = tw;
                canvas.height = th;
            }
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        };

        const render = (frameState) => {
            const S = getS();
            ensureSize();
            const light = S.isLight();
            if (light !== cachedLight || !sprites || (!sprites.texed && S.texturesReady?.())) {
                cachedLight = light;
                sprites = S.buildLive2DSprites(light);
            }
            const pal = S.getPalette(light, false);
            const {
                time = 0,
                outerRad = 0,
                innerRad = 0,
                vernierRad = 0,
                px = 0,
                py = 0,
                beat = 0,
                playing = false,
                progress = 0,
                chime = 0,
                burst: burstK = 0,
                hoverCrystal = 0,
                orbitBlend = 0,
                orbitSpin = 0,
                orbitItems = [],
                orbitSelected = 0,
                orbitHover = -1,
                spectrum = null
            } = frameState || {};

            const ob = Math.max(0, Math.min(1, Number(orbitBlend) || 0));
            const clusterVis = 1 - ob;
            lastOrbitBlend = ob;

            // Live2D 弹簧平滑（古金圣匣对鼠标视差略带柔缓滞后，悬停+节拍微绽）
            cageLagX += (px * 0.95 - cageLagX) * 0.14;
            cageLagY += (py * 0.95 - cageLagY) * 0.14;
            const bloomTarget = hoverCrystal * 0.85 + beat * 0.45 + chime * 0.95;
            bloomSmooth += (bloomTarget - bloomSmooth) * 0.14;
            beatAvg += (beat - beatAvg) * 0.06;
            const rise = Math.min(1, Math.max(0, beat - beatAvg - 0.05) * 3.2);
            if (rise > kick + 0.25) kickN += 1;
            kick = Math.max(kick * 0.86, rise);
            kickAt = (kickAt + 1) & 15;
            kickLog[kickAt] = kick;
            // 迸发脉冲（换歌、回到首页）：晶柱先收向焦点，再弹出过冲、回稳；头几帧渐入，不会突然一缩
            const bt = 1 - burstK;
            const bk = burstK > 0.001 ? -Math.exp(-3.2 * bt) * Math.cos(8 * bt) * Math.min(1, bt * 14) * clusterVis : 0;
            const bs = 1 + bk * 0.34;

            ctx.clearRect(0, 0, STAGE_W, STAGE_H);

            // ─── 1. 背景柔和冷暖水彩晕 + 棱镜色散光柱 ───
            ctx.save();
            S.drawGlow(ctx, 'halo' + light, () => [0, light ? 'rgba(220, 72, 108, 0.15)' : 'rgba(232, 42, 82, 0.28)', 0.45, light ? 'rgba(166, 214, 234, 0.18)' : 'rgba(72, 126, 168, 0.18)',
                0.78, light ? 'rgba(240, 192, 212, 0.09)' : 'rgba(154, 72, 112, 0.08)', 1, 'rgba(0,0,0,0)'], CX, CY, 236, 236, 18 / 236);
            ctx.restore();

            // ─── 2. 聚簇态双环细墨天文弧 + 静止电路引线（极致克制，如参考图 1 般通透高级） ───
            if (clusterVis > 0.02) {
                ctx.save();
                ctx.globalAlpha = clusterVis;

                // 2a) 精密星图引线与电路端点
                ctx.save();
                ctx.translate(ART_OFF_X, ART_OFF_Y);
                ctx.strokeStyle = pal.circuit;
                ctx.lineWidth = 0.85;
                ctx.lineCap = 'round';
                ctx.lineJoin = 'round';
                ctx.beginPath();
                ctx.moveTo(274, 102); ctx.lineTo(274, 34);
                ctx.moveTo(274, 124); ctx.lineTo(250, 100); ctx.lineTo(250, 56);
                ctx.stroke();
                ctx.beginPath(); ctx.arc(274, 27, 5.2, 0, S.TAU); ctx.strokeStyle = pal.ringOuter; ctx.stroke();
                S.drawDiamond(ctx, 250, 50, 3.2, 4.2, pal.ringOuter);

                ctx.strokeStyle = pal.circuit;
                ctx.beginPath();
                ctx.moveTo(14, 358); ctx.lineTo(74, 358); ctx.lineTo(106, 326); ctx.lineTo(128, 326);
                ctx.stroke();
                ctx.beginPath(); ctx.arc(132, 326, 2.0, 0, S.TAU); ctx.fillStyle = pal.ringOuter; ctx.fill();

                ctx.beginPath();
                ctx.moveTo(304, 494); ctx.lineTo(290, 508); ctx.lineTo(290, 608);
                ctx.moveTo(322, 502); ctx.lineTo(308, 516); ctx.lineTo(308, 574);
                ctx.stroke();
                ctx.beginPath(); ctx.arc(290, 614, 5.2, 0, S.TAU); ctx.strokeStyle = pal.ringOuter; ctx.stroke();
                ctx.beginPath(); ctx.arc(290, 614, 5.2, -Math.PI * 0.5, Math.PI * 0.5); ctx.fillStyle = pal.ringOuter; ctx.fill();
                ctx.beginPath(); ctx.arc(308, 579, 2.0, 0, S.TAU); ctx.fillStyle = pal.ringOuter; ctx.fill();
                ctx.restore();

                // 2b) 外层极细墨黑星轨断环（克制留白，零臃肿表盘刻度）
                ctx.save();
                ctx.translate(CX - px * 0.14, CY - py * 0.14);
                ctx.rotate(outerRad);
                const rO = 216;
                const arcsO = [[-2.48, -1.84], [-1.32, -0.78], [0.22, 1.18], [1.88, 2.90]];
                ctx.strokeStyle = pal.ringOuter;
                ctx.lineWidth = 1.05;
                ctx.lineCap = 'round';
                for (let i = 0; i < arcsO.length; i += 1) {
                    ctx.beginPath(); ctx.arc(0, 0, rO, arcsO[i][0], arcsO[i][1]); ctx.stroke();
                    const ea = arcsO[i][1];
                    ctx.beginPath(); ctx.arc(Math.cos(ea) * rO, Math.sin(ea) * rO, 2.0, 0, S.TAU);
                    ctx.fillStyle = pal.ringOuter; ctx.fill();
                }
                ctx.restore();

                // 2c) 内层反向微细断弧 + 实时播放进度极细金红弧
                ctx.save();
                ctx.translate(CX + px * 0.12, CY + py * 0.12);
                ctx.rotate(innerRad);
                ctx.strokeStyle = pal.ringInner;
                ctx.lineWidth = 0.8;
                ctx.beginPath(); ctx.arc(0, 0, 178, -2.26, -1.38); ctx.stroke();
                ctx.beginPath(); ctx.arc(0, 0, 178, -0.44, 0.62); ctx.stroke();
                ctx.beginPath(); ctx.arc(0, 0, 178, 1.56, 2.66); ctx.stroke();
                ctx.restore();

                const clampedProg = Math.max(0, Math.min(1, Number(progress) || 0));
                if (clampedProg > 0.002) {
                    ctx.save();
                    ctx.translate(CX + px * 0.12, CY + py * 0.12);
                    const rProg = 178;
                    const startA = -Math.PI * 0.5;
                    const endA = startA + clampedProg * S.TAU;
                    const pg = ctx.createLinearGradient(-rProg, -rProg, rProg, rProg);
                    pg.addColorStop(0, pal.ringGold);
                    pg.addColorStop(1, pal.ruby);
                    ctx.beginPath();
                    ctx.arc(0, 0, rProg, startA, endA);
                    ctx.strokeStyle = pg;
                    ctx.lineWidth = 1.25;
                    ctx.lineCap = 'round';
                    ctx.globalAlpha = clusterVis * 0.72;
                    ctx.stroke();
                    S.drawDiamond(ctx, Math.cos(endA) * rProg, Math.sin(endA) * rProg, 2.6, 2.6, pal.ruby);
                    ctx.restore();
                }

                // 2d) 晶簇下方柔和微弱水镜倒影
                ctx.save();
                ctx.translate(ART_OFF_X + px * 0.35, ART_OFF_Y + py * 0.2);
                ctx.globalAlpha = clusterVis * (light ? 0.12 : 0.18);
                S.drawGlow(ctx, 'ref' + light, () => [0, light ? 'rgba(156, 24, 52, 0.34)' : 'rgba(220, 44, 80, 0.42)', 0.55, light ? 'rgba(128, 172, 198, 0.22)' : 'rgba(84, 138, 184, 0.24)', 1, 'rgba(0,0,0,0)'],
                    274, 600, 56, 56, 4 / 56, (g) => g.ellipse(0, 2 / 56, 54 / 56, 14 / 56, 0, 0, S.TAU));
                ctx.restore();
                ctx.restore();
            }

            // ─── 3. 3D 倾斜椭圆星环轨道（03 歌单解构模式显现） ───
            if (ob > 0.02) {
                ctx.save();
                ctx.globalAlpha = ob;
                const scaleR = 0.72 + 0.28 * ob;
                // 主外椭圆星轨（极细墨黑实线 + 轻缺口）
                drawEllipticalOrbitRing(ctx, ORBIT_RX * scaleR, ORBIT_RY * scaleR, ORBIT_TILT, -2.6, 2.35, pal.ringOuter, 0.95);
                drawEllipticalOrbitRing(ctx, ORBIT_RX * scaleR, ORBIT_RY * scaleR, ORBIT_TILT, 2.65, 3.55, pal.ringGold, 0.85);
                // 中层古金虚线辅助轨道
                drawEllipticalOrbitRing(ctx, ORBIT_RX * 0.84 * scaleR, ORBIT_RY * 0.84 * scaleR, ORBIT_TILT, 0, S.TAU, pal.ringInner, 0.7, [5, 9]);
                // 内环护卫细轨
                drawEllipticalOrbitRing(ctx, ORBIT_RX * 0.60 * scaleR, ORBIT_RY * 0.60 * scaleR, ORBIT_TILT, -1.9, 1.55, pal.ringInner, 0.85);
                drawEllipticalOrbitRing(ctx, ORBIT_RX * 0.60 * scaleR, ORBIT_RY * 0.60 * scaleR, ORBIT_TILT, 2.1, 3.9, pal.ringGold, 0.75);
                ctx.restore();
            }

            // ─── 4. 计算所有 Live2D 冰晶部件在「聚簇 ↔ 3D 星环」之间的实时坐标与景深排序 ───
            const slotMetaByPrism = new Map();
            const activeSlotCount = Math.min(ORBIT_SLOTS.length, Math.max(1, orbitItems.length || ORBIT_SLOTS.length));
            lastSlotPositions = [];

            for (let sIdx = 0; sIdx < ORBIT_SLOTS.length; sIdx += 1) {
                const slot = ORBIT_SLOTS[sIdx];
                const ang = slot.angle + orbitSpin;
                const pos = projectOrbit(ang, 0.86 + 0.14 * ob);
                const item = orbitItems[sIdx] || null;
                const isSel = sIdx === orbitSelected;
                const isHov = sIdx === orbitHover;
                slotMetaByPrism.set(slot.prismIdx, {
                    slotIndex: sIdx,
                    tag: item?.tag || slot.tag,
                    label: item?.shortName || '',
                    hasItem: Boolean(item),
                    tx: pos.x,
                    ty: pos.y,
                    depth: pos.depth,
                    isSel,
                    isHov
                });
                lastSlotPositions.push({
                    slotIndex: sIdx,
                    x: pos.x,
                    y: pos.y,
                    r: 42,
                    hasItem: Boolean(item),
                    id: item?.id || null
                });
            }

            // 流光节奏：每 7 秒自己扫一次；点红宝石（chime）时立刻再扫一次
            const glintU = chime > 0.04 ? 1 - chime : ((time % 7) / 1.5);
            const glintA = glintU < 1 ? Math.sin(Math.max(0, glintU) * Math.PI) * (1 - ob) : 0;
            const glintD = -540 + 820 * Math.max(0, Math.min(1, glintU));
            // 流光层：整台每帧只合成一次。光带扫到的晶柱和剑各往这张离屏层再画一遍，
            // 全部画完后统一染上光带、一次叠回主画布（原先每枚晶柱各合成一次，开屏那道流光要花掉数倍绘制时间）
            let g2 = null;
            if (glintA > 0.01 && ctx.getTransform && typeof document !== 'undefined') {
                // 上下文只取一次：每帧 getContext 本身就不便宜
                g2 = glintCtx = glintCtx || document.createElement('canvas').getContext('2d');
                if (g2) {
                    const gc = g2.canvas;
                    if (gc.width !== canvas.width || gc.height !== canvas.height) { gc.width = canvas.width; gc.height = canvas.height; }
                    g2.setTransform(1, 0, 0, 1, 0, 0);
                    g2.globalCompositeOperation = 'source-over';
                    g2.clearRect(0, 0, gc.width, gc.height);
                }
            }
            const glintCopy = (a, img, x, y, w, h) => {
                g2.setTransform(ctx.getTransform());
                g2.globalAlpha = a;
                g2.drawImage(img, x, y, w, h);
            };

            // 悬浮长剑取代中央红宝石晶核，周围仍是可拆的矢量晶柱；两页都在
            const hero = S.heroImage?.() || null;
            const heroA = hero ? 1 : 0;
            const vecA = 1 - heroA;

            const renderQueue = [];
            const labelJobs = [];
            let coreLabel = null;
            let selectedTargetPos = null;

            for (let i = 0; i < sprites.prisms.length; i += 1) {
                const p = sprites.prisms[i];
                const sp = p.color;
                // 聚簇态：每枚晶柱沿自己的放射方向呼吸，悬停/节拍/点击时整簇向外迸开，再叠独立 Z 深度视差
                const br = bloomSmooth + bk * 4 + 0.16 + Math.sin(time * 1.45 + p.phase) * 0.16 + kickOf(p) * 0.7;
                const parScale = 0.45 + (p.z + 0.65) * 0.65;
                const restX = sp.cx + ART_OFF_X + px * parScale + p.bloom[0] * br;
                const restY = sp.cy + ART_OFF_Y + py * parScale + p.bloom[1] * br;
                const restRot = Math.sin(time * 1.1 + p.phase) * 0.018 + (px * 0.0022 * p.z);

                const slotInfo = slotMetaByPrism.get(i);
                if (slotInfo) {
                    // 解构飞向 3D 倾斜星环（带微弧轨迹，避免直线穿越红宝石）
                    const arcLift = Math.sin(ob * Math.PI) * (slotInfo.depth >= 0 ? 22 : -22);
                    const orbBob = Math.sin(time * 1.65 + p.phase) * 4.5;
                    const orbX = slotInfo.tx + px * (0.28 + (slotInfo.depth + 1) * 0.22);
                    const orbY = slotInfo.ty + py * (0.22 + (slotInfo.depth + 1) * 0.16) + orbBob;
                    const x = restX + (orbX - restX) * ob;
                    const y = restY + (orbY - restY) * ob + arcLift;
                    const perspScale = p.orbitScale * (0.86 + (slotInfo.depth + 1) * 0.15) * (slotInfo.isSel ? 1.18 : (slotInfo.isHov ? 1.08 : 0.96));
                    const scale = (1 + (perspScale - 1) * ob) * bs;
                    const rot = restRot * (1 - ob) + (Math.sin(time * 1.2 + p.phase) * 0.04 - p.ang) * ob;
                    // 未选中晶石在轨道上优雅褪为素墨银灰，唯有选中/悬停晶石焕发全彩水彩流光！
                    const colorRatio = (1 - ob) + ob * (slotInfo.isSel ? 1 : (slotInfo.isHov ? 0.72 : 0.04));
                    const sortZ = (1 - ob) * p.z + ob * (slotInfo.depth * 0.95);
                    if (slotInfo.isSel) selectedTargetPos = { x, y };
                    renderQueue.push({ kind: 'prism', prism: p, x, y, scale, rot, colorRatio, alpha: slotInfo.hasItem || ob < 0.5 ? 1 : 0.42, sortZ, slotInfo });
                } else {
                    // 没有槽位的小晶在解构时缩小淡退，散成星环外的护晶微光
                    const exAng = i * 0.9 + orbitSpin * 0.6;
                    const exPos = projectOrbit(exAng, 1.06);
                    const x = restX + (exPos.x - restX) * ob;
                    const y = restY + (exPos.y - restY) * ob;
                    const scale = (1 + (0.22 - 1) * ob) * bs;
                    const alpha = 1 - ob * 0.8;
                    renderQueue.push({ kind: 'prism', prism: p, x, y, scale, rot: restRot - p.ang * ob, colorRatio: 1 - ob * 0.85, alpha, sortZ: (1 - ob) * p.z + ob * -0.5, slotInfo: null });
                }
            }

            // 中央红宝石晶核 + 古金圣匣（解构时恒定稳立于 3D 椭圆中心，略缩小至 0.86x 衬托星环！）
            const coreScale = 1 - ob * 0.14;
            const rubyX = sprites.ruby.cx + ART_OFF_X + px * 0.72;
            const rubyY = sprites.ruby.cy + ART_OFF_Y + py * 0.72 + Math.sin(time * 1.6) * 2.6;
            // 有长剑时晶核退到中景：下排晶柱压在剑身前，剑像嵌在晶簇里
            const coreSortZ = (1 - ob) * (hero ? 0.1 : 0.56) + ob * 0.05;
            renderQueue.push({ kind: 'core', x: rubyX, y: rubyY, scale: coreScale, sortZ: coreSortZ });

            renderQueue.sort((a, b) => a.sortZ - b.sortZ);

            // 若处于 3D 星环模式，在中央红宝石和选中晶石之间渲染实时音频波形弦（先于前景层绘制）
            if (ob > 0.18 && selectedTargetPos) {
                drawWaveformTether(ctx, rubyX, rubyY, selectedTargetPos.x, selectedTargetPos.y, time, beat, playing, spectrum, pal, Math.min(1, (ob - 0.18) / 0.5));
            }

            // 原画晶簇：以红宝石为锚点整体呼吸、视差、随节拍微绽；流光用原画自身做遮罩扫过
            const heroK = hero ? (HERO_H / hero.naturalHeight) * (1 - ob * 0.56) * (1 + bloomSmooth * 0.03) : 1;
            const heroTilt = Math.sin(time * 0.9) * 0.012 + px * 0.0004;
            const heroDy = hero ? (HERO_ANCHOR_Y - (hero.parts ? 264.5 / 1220 : HERO_RUBY_Y)) * hero.naturalHeight * heroK : 0;
            const heroRubyX = rubyX + Math.sin(heroTilt) * heroDy;
            const heroRubyY = rubyY - Math.cos(heroTilt) * heroDy;
            // 剑后天光：一束自上而下的冷光照着剑，光里有细尘慢慢往上飘
            const drawHeroLight = () => {
                const la = heroA * (1 - ob);
                if (la < 0.01) return;
                const pulse = 0.78 + beat * 0.3 + Math.sin(time * 0.7) * 0.08;
                ctx.save();
                ctx.globalCompositeOperation = light ? 'source-over' : 'lighter';
                ctx.globalAlpha = la * pulse * (light ? 0.7 : 0.62);
                ctx.translate(heroRubyX, heroRubyY + 10);
                ctx.scale(1, 3.4);
                S.drawGlow(ctx, 'hl' + light, () => [0, light ? 'rgba(206,226,250,0.55)' : 'rgba(180,214,255,0.4)', 0.5, light ? 'rgba(206,226,250,0.16)' : 'rgba(160,200,255,0.12)', 1, 'rgba(160,200,255,0)'], 0, 0, 50);
                ctx.restore();
            };
            const drawHeroMotes = () => {
                const la = heroA * (1 - ob);
                if (la < 0.01) return;
                ctx.save();
                ctx.globalCompositeOperation = light ? 'source-over' : 'lighter';
                ctx.fillStyle = light ? 'rgba(176,138,66,1)' : 'rgba(222,236,255,1)';
                for (let i = 0; i < 22; i += 1) {
                    const s1 = Math.sin(i * 12.9898) * 43758.5453;
                    const r1 = s1 - Math.floor(s1);
                    const s2 = Math.sin(i * 78.233) * 12543.123;
                    const r2 = s2 - Math.floor(s2);
                    const ph = (time * (0.035 + r2 * 0.05) + r1) % 1;
                    const mx = heroRubyX + (r1 - 0.5) * 64 + Math.sin(time * 0.8 + i) * 5;
                    const my = heroRubyY + 330 - ph * 400;
                    const ma = Math.sin(ph * Math.PI) * (0.35 + r2 * 0.5) * (0.7 + beat * 0.5);
                    ctx.globalAlpha = la * ma * (light ? 0.6 : 0.85);
                    const ms = 1 + r2 * 1.5;
                    ctx.beginPath(); ctx.arc(mx, my, ms, 0, S.TAU); ctx.fill();
                }
                ctx.restore();
            };
            const drawHero = () => {
                const w = hero.naturalWidth;
                const h = hero.naturalHeight;
                const k = heroK;
                const ax = w * 0.5;
                const ay = h * HERO_ANCHOR_Y;
                ctx.save();
                ctx.globalAlpha = heroA;
                // 悬在晶核原位：跟着晶核上下浮动，绕剑身中点轻轻摆
                ctx.translate(rubyX, rubyY);
                ctx.rotate(heroTilt);
                ctx.scale(k, k);
                // 剑身冷光：沿剑身拉长的柔光，随节拍和点击亮起
                const halo = Math.min(1, (light ? 0.2 : 0.3) + beat * 0.32 + chime * 0.45);
                ctx.save();
                ctx.globalCompositeOperation = light ? 'source-over' : 'lighter';
                ctx.globalAlpha = heroA * halo;
                ctx.translate(0, h * (0.62 - HERO_ANCHOR_Y));
                ctx.scale(1, 5.2);
                S.drawGlow(ctx, 'hh' + light, () => [0, light ? 'rgba(196,222,255,0.5)' : 'rgba(170,210,255,0.62)', 0.45, light ? 'rgba(196,222,255,0.14)' : 'rgba(150,190,255,0.2)', 1, 'rgba(150,190,255,0)'], 0, 0, w * 0.55);
                ctx.restore();
                if (hero.parts) {
                    const still = global.MusicMotion?.reduced?.() ?? global.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
                    for (const part of hero.parts) {
                        const {img, x, y, depth} = part;
                        const dx = x-ax + depth*(px*.32 + Math.sin(time*.8)*2);
                        const dy = y-ay + depth*(py*.32 + Math.sin(time*1.2)*3);
                        ctx.drawImage(img, dx, dy);
                        S.drawSwordLight(ctx, part, dx, dy, time, still);
                        if (g2 && depth) glintCopy(heroA, img, dx, dy, img.naturalWidth, img.naturalHeight);
                    }
                } else {
                    ctx.drawImage(hero, -ax, -ay, w, h);
                    if (g2) glintCopy(heroA, hero, -ax, -ay, w, h);
                }
                ctx.restore();
            };

            // 迸发芯：光楔垫在晶柱后面，暖光叠在背景晶柱上、长剑下
            const burst = (part) => S.drawBurstCore(ctx, S.BURST_F[0] + ART_OFF_X + px * 0.6, S.BURST_F[1] + ART_OFF_Y + py * 0.6, clusterVis, bloomSmooth + beat * 0.5 + burstK * 1.4 + kick * 0.4, time, light, part);
            burst(0);
            if (bt < 1) S.drawBurstWave(ctx, S.BURST_F[0] + ART_OFF_X + px * 0.6, S.BURST_F[1] + ART_OFF_Y + py * 0.6, bt, clusterVis, light);

            // ─── 5. 按景深顺序绘制所有独立 Live2D 部件 ───
            for (let i = 0; i < renderQueue.length; i += 1) {
                const item = renderQueue[i];
                if (item.kind === 'core') {
                    // 红宝石心跳呼吸光晕
                    ctx.save();
                    // 光晕跟着红宝石走：镜面页在剑的护手上，星环页回到星环中心
                    const auraX = item.x + (heroRubyX - item.x) * heroA;
                    const auraY = item.y + (heroRubyY - item.y) * heroA;
                    const auraR = (88 + beat * 46) * item.scale * (1 - heroA * 0.32);
                    ctx.globalAlpha *= light ? 0.24 + beat * 0.22 : 0.36 + beat * 0.24;
                    S.drawGlow(ctx, 'aura' + light, () => [0, light ? 'rgb(210, 26, 62)' : 'rgb(240, 38, 82)', 1, 'rgba(200, 20, 50, 0)'], auraX, auraY, auraR, auraR, 0.06);
                    burst(1);
                    if (heroA > 0.01) { drawHeroLight(); drawHero(); burst(2); }
                    ctx.globalAlpha = vecA;

                    // 绘制 18 切面红宝石精灵
                    ctx.translate(item.x, item.y);
                    ctx.scale(item.scale, item.scale);
                    ctx.rotate(Math.sin(time * 1.3) * 0.014 + px * 0.0025);
                    const rb = sprites.ruby;
                    if (vecA > 0.01) ctx.drawImage(rb.canvas, rb.ox - rb.cx, rb.oy - rb.cy, rb.w, rb.h);
                    ctx.restore();

                    // 绘制独立带弹簧滞后的古金圣匣丝线 + 4 条实时摆动坠链！
                    ctx.save();
                    ctx.globalAlpha = vecA;
                    const cageX = item.x + (cageLagX - px * 0.72) * 0.9;
                    const cageY = item.y + (cageLagY - py * 0.72) * 0.9;
                    ctx.translate(cageX, cageY);
                    ctx.scale(item.scale, item.scale);
                    ctx.rotate(-Math.sin(time * 1.15) * 0.016 + cageLagX * 0.003);
                    const fg = sprites.filigree;
                    if (vecA > 0.01) ctx.drawImage(fg.canvas, fg.ox - fg.cx, fg.oy - fg.cy, fg.w, fg.h);

                    // 4 条古金泪滴微珠垂链（随钟摆与节拍轻晃）
                    const chains = [
                        { x: 249 - fg.cx, y: 344 - fg.cy, len: 24, ph: 0.3, ruby: false },
                        { x: 277 - fg.cx, y: 420 - fg.cy, len: 30, ph: 1.2, ruby: true },
                        { x: 314 - fg.cx, y: 348 - fg.cy, len: 22, ph: 2.4, ruby: false },
                        { x: 295 - fg.cx, y: 376 - fg.cy, len: 18, ph: 3.7, ruby: true }
                    ];
                    for (let c = 0; vecA > 0.01 && c < chains.length; c += 1) {
                        const ch = chains[c];
                        const sway = Math.sin(time * 1.45 + ch.ph) * (2.2 + beat * 3.5) + px * 0.24;
                        const ex = ch.x + sway;
                        const ey = ch.y + ch.len;
                        ctx.beginPath();
                        ctx.moveTo(ch.x, ch.y);
                        ctx.quadraticCurveTo(ch.x + sway * 0.35, ch.y + ch.len * 0.55, ex, ey);
                        ctx.strokeStyle = pal.gold;
                        ctx.lineWidth = 1.05;
                        ctx.stroke();
                        S.drawDiamond(ctx, ex, ey + 5, 3.2, 6.4, ch.ruby ? pal.ruby : pal.goldHi, pal.goldDark, 0.75);
                    }

                    // 红宝石内火星芒
                    ctx.globalAlpha = 1;
                    const starPulse = 0.74 + 0.26 * Math.sin(time * 2.1) + beat * 0.25 + chime * 0.65;
                    S.drawStarFlare(ctx, -7 + px * 0.3, -28 + py * 0.22, 13 * starPulse, 4.5, '#fff6f8', 0.94 * vecA);
                    ctx.restore();
                    if (heroA > 0.01 && !hero.parts) S.drawStarFlare(ctx, heroRubyX - 4, heroRubyY - 6, 11 * starPulse, 4.5, '#fff6f8', 0.94 * heroA);

                    // 解构星环中心标注：只登记位置，等轨道冰晶全部画完再刻在最上层，免得被转到前面的冰晶压住
                    if (ob > 0.35) coreLabel = item;
                    continue;
                }

                // 3D 星环悬浮软影（让每枚轨道冰晶真正悬浮在水镜上方，呈现立体空间感）
                if (ob > 0.25 && item.slotInfo) {
                    ctx.save();
                    ctx.globalAlpha = Math.min(1, (ob - 0.25) / 0.5) * (light ? 0.14 : 0.24) * item.alpha;
                    const sel = item.slotInfo.isSel;
                    S.drawGlow(ctx, 'ss' + (sel ? 2 : light), () => [0, sel ? 'rgba(165, 20, 48, 0.48)' : (light ? 'rgba(22, 26, 36, 0.42)' : 'rgba(120, 170, 216, 0.36)'), 1, 'rgba(0,0,0,0)'],
                        item.x, item.y + 34, 26, 26, 2 / 26, (g) => g.ellipse(0, 0, 24 / 26, 7 / 26, 0, 0, S.TAU));
                    ctx.restore();
                }

                // 绘制独立手绘冰晶柱（在彩色与素墨银灰之间丝滑交叉淡入淡出）
                // 压在剑身前的晶柱半透，剑像冻在冰里还能透出来
                const frontK = heroA && item.sortZ > coreSortZ ? 1 - (light ? 0.2 : 0.42) * (1 - ob) : 1;
                const spC = item.prism.color;
                const spM = item.prism.mono;
                ctx.save();
                ctx.translate(item.x, item.y);
                ctx.rotate(item.rot);
                ctx.scale(item.scale, item.scale);

                if (item.colorRatio < 0.99) {
                    ctx.globalAlpha = frontK * item.alpha * (1 - item.colorRatio * 0.88);
                    ctx.drawImage(spM.canvas, spM.ox - spM.cx, spM.oy - spM.cy, spM.w, spM.h);
                }
                if (item.colorRatio > 0.01) {
                    ctx.globalAlpha = frontK * item.alpha * item.colorRatio;
                    ctx.drawImage(spC.canvas, spC.ox - spC.cx, spC.oy - spC.cy, spC.w, spC.h);
                    // 流光：一道斜光按原画坐标扫过整簇；光带还没扫到或已经扫过的晶柱整枚跳过
                    const gp = 0.53 * spC.ox - 0.85 * spC.oy;
                    if (g2 && !item.prism.lite && glintD + 50 > gp - 0.85 * spC.h && glintD - 50 < gp + 0.53 * spC.w) {
                        glintCopy(item.alpha * item.colorRatio, spC.canvas, spC.ox - spC.cx, spC.oy - spC.cy, spC.w, spC.h);
                    }
                    // 晶尖色散闪烁：偶尔一枚晶尖亮起一颗带虹边的星芒
                    const tw = Math.max(Math.pow(Math.max(0, Math.sin(time * 0.83 + item.prism.phase * 4.1)), 14), kickOf(item.prism) * Math.max(0, Math.sin(item.prism.phase * 5.3 + kickN * 2.4)) * 0.8) * (1 - ob) * item.colorRatio;
                    if (tw > 0.04 && item.prism.tip && !item.prism.lite) {
                        const tx = item.prism.tip[0] - spC.cx;
                        const ty = item.prism.tip[1] - spC.cy;
                        const r = 5 + tw * 9;
                        S.drawStarFlare(ctx, tx - 0.9, ty, r, 1.8, 'rgba(120, 220, 255, 0.9)', tw * 0.55);
                        S.drawStarFlare(ctx, tx + 0.9, ty, r, 1.8, 'rgba(255, 120, 168, 0.9)', tw * 0.55);
                        S.drawStarFlare(ctx, tx, ty, r * 0.9, 1.6, '#ffffff', tw);
                    }
                }
                ctx.restore();

                // 3D 星环模式：编号与短标签先登记，等全部晶石画完再统一刻在最上层，免得被后画的冰晶盖住
                if (ob > 0.32 && item.slotInfo) labelJobs.push(item);
            }

            if (g2) {
                const gx = (d) => 0.53 * d + ART_OFF_X;
                const gy = (d) => -0.85 * d + ART_OFF_Y;
                g2.setTransform(ctx.getTransform());
                g2.globalAlpha = 1;
                g2.globalCompositeOperation = 'source-in';
                const lg = g2.createLinearGradient(gx(glintD - 46), gy(glintD - 46), gx(glintD + 46), gy(glintD + 46));
                lg.addColorStop(0, 'rgba(255,255,255,0)');
                lg.addColorStop(0.42, light ? 'rgba(255,250,246,0.55)' : 'rgba(214,236,255,0.5)');
                lg.addColorStop(0.5, 'rgba(255,255,255,0.95)');
                lg.addColorStop(0.58, light ? 'rgba(255,226,236,0.5)' : 'rgba(255,196,214,0.45)');
                lg.addColorStop(1, 'rgba(255,255,255,0)');
                g2.fillStyle = lg;
                g2.fillRect(0, 0, STAGE_W, STAGE_H);
                ctx.save();
                ctx.globalAlpha = glintA * (light ? 0.72 : 0.66);
                ctx.globalCompositeOperation = light ? 'source-over' : 'lighter';
                ctx.drawImage(g2.canvas, 0, 0, STAGE_W, STAGE_H);
                ctx.restore();
            }

            if (coreLabel) {
                const item = coreLabel;
                ctx.save();
                ctx.globalAlpha = Math.min(1, (ob - 0.35) / 0.45) * 0.82;
                ctx.fillStyle = pal.circuit;
                ctx.strokeStyle = pal.circuit;
                ctx.font = '500 10px "Consolas", "SFMono-Regular", monospace';
                ctx.letterSpacing = '1.8px';
                const text = playing ? 'CORE // LIVE' : 'CORE // AUTO';
                // 引线避开红宝石轮廓：自下肩部斜出，再水平拉向标注；右侧被转过来的冰晶挡住就换到左侧
                const tw = ctx.measureText(text).width + 4;
                const ly = item.y + 70;
                // 标注框与轨道冰晶的重叠面积：哪边挡得少就落在哪边
                const blocked = (x0, x1) => renderQueue.reduce((sum, o) => {
                    if (o.kind !== 'prism' || !o.slotInfo) return sum;
                    const hh = (o.prism?.len || 150) * o.scale * 0.5;
                    const hw = 22 * o.scale + 4;
                    const ox = Math.min(x1, o.x + hw) - Math.max(x0, o.x - hw);
                    const oy = Math.min(ly + 10, o.y + hh) - Math.max(ly - 10, o.y - hh);
                    return ox > 0 && oy > 0 ? sum + ox * oy : sum;
                }, 0);
                const bl = blocked(item.x - 76 - tw, item.x - 30);
                const br = blocked(item.x + 30, item.x + 76 + tw);
                const side = bl < br ? -1 : 1;
                // 两边都被转过来的冰晶压着：标注退成一层淡影，不和晶石抢
                ctx.globalAlpha *= Math.max(0.12, 1 - Math.min(bl, br) / (tw * 2.5));
                const lx = item.x + 52 * side;
                ctx.textAlign = side > 0 ? 'left' : 'right';
                ctx.lineWidth = 1;
                ctx.beginPath();
                ctx.moveTo(item.x + 30 * side, item.y + 46);
                ctx.lineTo(lx, ly);
                ctx.lineTo(lx + 18 * side, ly);
                ctx.stroke();
                ctx.beginPath();
                ctx.arc(item.x + 30 * side, item.y + 46, 1.6, 0, Math.PI * 2);
                ctx.fill();
                ctx.lineJoin = 'round';
                ctx.lineWidth = 3;
                ctx.strokeStyle = light ? 'rgba(250, 247, 243, 0.92)' : 'rgba(12, 14, 22, 0.9)';
                ctx.strokeText(text, lx + 24 * side, ly + 3.5);
                ctx.fillText(text, lx + 24 * side, ly + 3.5);
                ctx.restore();
            }

            if (labelJobs.length) {
                const halo = light ? 'rgba(250, 247, 243, 0.92)' : 'rgba(12, 14, 22, 0.9)';
                for (let j = 0; j < labelJobs.length; j += 1) {
                    const item = labelJobs[j];
                    const si = item.slotInfo;
                    // 近处的星环标签更亮，远处的退后，但都要读得清
                    const nearK = Math.max(0, Math.min(1, (item.y - CY) / 160 + 0.5));
                    const labelAlpha = Math.min(1, (ob - 0.32) / 0.45) * (si.hasItem ? 0.72 + nearK * 0.28 : (si.isHov ? 0.95 : 0.5));
                    ctx.save();
                    ctx.globalAlpha = labelAlpha;

                    if (si.isSel || si.isHov) {
                        ctx.strokeStyle = si.isSel ? pal.ruby : pal.gold;
                        ctx.lineWidth = si.isSel ? 1.0 : 0.8;
                        const bx = item.x;
                        const by = item.y;
                        const br = 28;
                        ctx.beginPath();
                        ctx.moveTo(bx - br, by - br + 7); ctx.lineTo(bx - br, by - br); ctx.lineTo(bx - br + 7, by - br);
                        ctx.moveTo(bx + br - 7, by + br); ctx.lineTo(bx + br, by + br); ctx.lineTo(bx + br, by + br - 7);
                        ctx.stroke();
                    }

                    const vx = item.x - CX;
                    const vy = item.y - CY;
                    const vLen = Math.hypot(vx, vy) || 1;
                    const halfH = (item.prism?.len || 150) * item.scale * 0.5;
                    const outX = item.x + (vx / vLen) * 38;
                    // 远端（上方）的晶石：标签两行整块抬到晶尖之上，免得歌单名压在晶尖上
                    const outY = vy < -70 ? item.y - halfH - 38 * labelBoost : item.y + (vy / vLen) * 30;
                    const rightSide = vx >= -12;
                    ctx.textAlign = Math.abs(vx) < 42 ? 'center' : (rightSide ? 'left' : 'right');
                    ctx.lineJoin = 'round';
                    ctx.lineWidth = 3;
                    ctx.strokeStyle = halo;
                    refreshLabelBoost();
                    const fb = labelBoost;
                    ctx.font = si.isSel ? `600 ${(10.5 * fb).toFixed(1)}px "JetBrains Mono", Consolas, monospace` : `400 ${(10 * fb).toFixed(1)}px "JetBrains Mono", Consolas, monospace`;
                    ctx.fillStyle = si.isSel ? pal.ruby : pal.circuit;
                    const tag = si.isSel ? `${si.tag} ◆` : si.tag;
                    ctx.strokeText(tag, outX, outY);
                    ctx.fillText(tag, outX, outY);

                    // 空槽常驻一行淡淡的邀请，悬停时转红加粗：不必先摸到才知道这里能放新歌单
                    const emptyInvite = !si.hasItem ? (si.isHov ? '+ 新建歌单' : '+ 空槽') : '';
                    if (emptyInvite) {
                        ctx.font = `${si.isHov ? 600 : 400} ${(si.isHov ? 12 : 11) * fb}px "MiSans", "PingFang SC", "Microsoft YaHei", sans-serif`;
                        ctx.fillStyle = si.isHov ? pal.ruby : (pal.inkSoft || pal.ink);
                        if (!si.isHov) ctx.globalAlpha = labelAlpha * 0.8;
                        ctx.strokeText(emptyInvite, outX, outY + 15 * fb);
                        ctx.fillText(emptyInvite, outX, outY + 15 * fb);
                    }
                    if (si.label) {
                        ctx.font = si.isSel ? `600 ${(12.5 * fb).toFixed(1)}px "MiSans", "PingFang SC", "Microsoft YaHei", sans-serif` : `500 ${(12 * fb).toFixed(1)}px "MiSans", "PingFang SC", "Microsoft YaHei", sans-serif`;
                        ctx.fillStyle = (si.isSel || si.isHov) ? pal.ink : (pal.inkSoft || pal.ink);
                        ctx.globalAlpha = labelAlpha * (si.isSel || si.isHov ? 1 : 0.74);
                        // 标签放大后可能伸出画布左右边：按实际字宽往里收，整段都留在画面内
                        const lw = ctx.measureText(si.label).width;
                        const align = ctx.textAlign;
                        const left = align === 'right' ? outX - lw : (align === 'center' ? outX - lw / 2 : outX);
                        const shift = Math.max(0, 6 - left) - Math.max(0, left + lw - (STAGE_W - 6));
                        ctx.strokeText(si.label, outX + shift, outY + 15 * fb);
                        ctx.fillText(si.label, outX + shift, outY + 15 * fb);
                    }
                    ctx.restore();
                }
            }

            if (hero) drawHeroMotes();

            // ─── 6. 点击晶簇释放的共鸣罗盘波纹 ───
            if (chime > 0.01) {
                ctx.save();
                ctx.translate(CX + px * 0.35, CY + py * 0.35);
                const spread = 1 - chime;
                ctx.strokeStyle = pal.gold;
                ctx.lineWidth = 1.4 * chime;
                ctx.globalAlpha = chime * 0.85;
                ctx.beginPath(); ctx.arc(0, 0, 64 + spread * 212, 0, S.TAU); ctx.stroke();
                ctx.strokeStyle = pal.ruby;
                ctx.lineWidth = 1.1 * chime;
                ctx.globalAlpha = chime * 0.65;
                ctx.beginPath(); ctx.arc(0, 0, 42 + spread * 148, 0, S.TAU); ctx.stroke();
                ctx.restore();
            }

            // ─── 7. 前景碎晶与浮游尘钻：绽开时沿放射方向被推远 ───
            ctx.save();
            ctx.translate(ART_OFF_X + px * 1.15, ART_OFF_Y + py * 1.15);
            for (let i = 0; i < shards.length; i += 1) {
                const sh = shards[i];
                const fy = Math.sin(time * sh.spd + sh.ph) * 6;
                const fx = Math.cos(time * sh.spd * 0.7 + sh.ph) * 2.5;
                ctx.save();
                const rr = Math.max(4, sh.r + bloomSmooth * 30 + bk * 80 + kickLog[(kickAt - 8) & 15] * 9);
                ctx.translate(S.BURST_F[0] + sh.dx * rr + fx, S.BURST_F[1] + sh.dy * rr + fy);
                ctx.rotate(sh.ang + Math.sin(time * 0.5 + sh.ph) * 0.08);
                if (sh.kind === 'ice' || sh.kind === 'blush') {
                    // 细长的碎片，尖头朝外：受光半边白、背光半边带色，中间一道脊
                    const s = sh.s * (1 - ob * 0.25);
                    ctx.beginPath();
                    ctx.moveTo(0, -s * 1.7); ctx.lineTo(s * 0.46, -s * 0.2); ctx.lineTo(s * 0.08, s * 1.1); ctx.lineTo(-s * 0.42, s * 0.2);
                    ctx.closePath();
                    ctx.fillStyle = sh.kind === 'ice' ? pal.iceCyan : pal.blush;
                    ctx.fill();
                    ctx.strokeStyle = pal.ink;
                    ctx.lineWidth = 0.8;
                    ctx.stroke();
                    // 背光那半边的下半截再压深一层：碎片有了第三个面，亮色纸面上不再只是一枚描边的菱形
                    ctx.beginPath();
                    ctx.moveTo(s * 0.46, -s * 0.2); ctx.lineTo(s * 0.08, s * 1.1); ctx.lineTo(s * 0.04, -s * 0.2);
                    ctx.closePath();
                    ctx.globalAlpha = sh.kind === 'ice' ? (light ? 0.78 : 0.6) : 0.34;
                    ctx.fillStyle = pal.iceDeep;
                    ctx.fill();
                    ctx.globalAlpha = 1;
                    ctx.beginPath();
                    ctx.moveTo(0, -s * 1.7); ctx.lineTo(s * 0.08, s * 1.1); ctx.lineTo(-s * 0.42, s * 0.2);
                    ctx.closePath();
                    ctx.fillStyle = pal.white;
                    ctx.fill();
                    ctx.lineWidth = 0.5;
                    ctx.stroke();
                } else {
                    const fill = sh.kind === 'ruby' ? pal.ruby : (sh.kind === 'gold' ? pal.gold : pal.ringOuter);
                    S.drawDiamond(ctx, 0, 0, sh.s * 0.75, sh.s, fill);
                }
                ctx.restore();
            }
            ctx.restore();
        };

        // 命中检测：将画布归一化坐标 (0..1, 0..1) 映射回 680×680，精准检测点击/悬停了哪枚星环晶石或中央红宝石
        const hitTestOrbit = (normX, normY) => {
            if (lastOrbitBlend < 0.35) return null;
            const x = normX * STAGE_W;
            const y = normY * STAGE_H;
            let best = null;
            let bestDist = 48;
            for (let i = 0; i < lastSlotPositions.length; i += 1) {
                const sp = lastSlotPositions[i];
                if (!sp.hasItem) continue;
                const d = Math.hypot(x - sp.x, y - sp.y);
                if (d < bestDist) {
                    bestDist = d;
                    best = { type: 'slot', slotIndex: sp.slotIndex, id: sp.id, normX: sp.x / STAGE_W, normY: sp.y / STAGE_H };
                }
            }
            if (best) return best;
            if (Math.hypot(x - CX, y - CY) < 54) {
                return { type: 'core', normX: 0.5, normY: 0.5 };
            }
            // 空槽：还没有歌单的冰晶位，点它就地新建一张
            bestDist = 40;
            for (let i = 0; i < lastSlotPositions.length; i += 1) {
                const sp = lastSlotPositions[i];
                if (sp.hasItem) continue;
                const d = Math.hypot(x - sp.x, y - sp.y);
                if (d < bestDist) {
                    bestDist = d;
                    best = { type: 'empty', slotIndex: sp.slotIndex, normX: sp.x / STAGE_W, normY: sp.y / STAGE_H };
                }
            }
            if (best) return best;
            return null;
        };

        const getOrbitScreenPos = (slotIndex) => {
            const sp = lastSlotPositions[slotIndex];
            return sp ? { normX: sp.x / STAGE_W, normY: sp.y / STAGE_H } : null;
        };

        const destroy = () => { sprites = null; glintCtx = null; lastSlotPositions = []; };
        return { render, hitTestOrbit, getOrbitScreenPos, destroy };
    };

    // ---------- 16 切面实时交互流光红宝石主按钮 Canvas 渲染器 ----------
    const createRubyButtonRenderer = (canvas) => {
        if (!canvas || typeof canvas.getContext !== 'function') {
            return { render() {} };
        }
        const ctx = canvas.getContext('2d');
        const W = 420;
        const H = 124;

        const render = (lightPosX = 0.35, lightPosY = 0.35, hover = 0, time = 0, beat = 0) => {
            const S = getS();
            const dpr = Math.min(2, global.devicePixelRatio || 1);
            const tw = Math.round(W * dpr);
            const th = Math.round(H * dpr);
            if (canvas.width !== tw || canvas.height !== th) {
                canvas.width = tw;
                canvas.height = th;
            }
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.clearRect(0, 0, W, H);

            const light = S.isLight();
            const pal = S.getPalette(light, false);
            const cx = 210;
            const cy = 62;
            const outer = [[210, 14], [398, 62], [210, 110], [22, 62]];
            const inner = [[210, 27], [340, 62], [210, 97], [80, 62]];

            ctx.save();
            ctx.shadowColor = light ? 'rgba(92, 8, 26, 0.30)' : 'rgba(220, 24, 64, 0.38)';
            ctx.shadowBlur = 18 + hover * 8 + beat * 10;
            ctx.shadowOffsetY = 6;
            S.tracePoly(ctx, outer);
            ctx.fillStyle = '#4e0414';
            ctx.fill();
            ctx.restore();

            ctx.save();
            S.tracePoly(ctx, outer);
            ctx.clip();

            const lx = 70 + lightPosX * 280;
            const ly = 16 + lightPosY * 92;
            const boost = Math.round(hover * 18 + beat * 12);
            const facets = [
                { p: [outer[3], outer[0], inner[0], inner[3]], c: [`rgb(${224 + boost}, 46, 82)`, '#980e2b'] },
                { p: [outer[0], outer[1], inner[1], inner[0]], c: [`rgb(${178 + boost}, 18, 52)`, '#5c0518'] },
                { p: [outer[3], inner[3], inner[2], outer[2]], c: ['#9a0e2b', '#4d0414'] },
                { p: [inner[1], outer[1], outer[2], inner[2]], c: ['#580517', '#260109'] },
                { p: [outer[3], [116, 36], inner[3]], c: ['rgb(245, 86, 118)', '#b51435'] },
                { p: [[304, 36], outer[1], inner[1]], c: ['#8e0c27', '#3b020e'] },
                { p: [outer[3], inner[3], [116, 88]], c: ['#780820', '#400310'] },
                { p: [inner[1], outer[1], [304, 88]], c: ['#400310', '#1d0107'] },
                { p: [inner[3], inner[0], [cx, cy]], c: [`rgb(${232 + boost}, 52, 88)`, '#ad1132'] },
                { p: [inner[0], inner[1], [cx, cy]], c: ['#b41436', '#6e071d'] },
                { p: [inner[3], [cx, cy], inner[2]], c: ['#a61130', '#5e0618'] },
                { p: [[cx, cy], inner[1], inner[2]], c: ['#66061b', '#36020d'] }
            ];
            for (let i = 0; i < facets.length; i += 1) {
                const f = facets[i];
                S.tracePoly(ctx, f.p);
                const g = ctx.createLinearGradient(f.p[0][0], f.p[0][1], f.p[2][0], f.p[2][1]);
                g.addColorStop(0, f.c[0]);
                g.addColorStop(1, f.c[1]);
                ctx.fillStyle = g;
                ctx.fill();
            }

            const sheen = ctx.createRadialGradient(lx, ly, 4, lx, ly, 168);
            sheen.addColorStop(0, `rgba(255, 214, 224, ${(0.34 + hover * 0.22).toFixed(3)})`);
            sheen.addColorStop(0.42, `rgba(255, 112, 146, ${(0.14 + hover * 0.12).toFixed(3)})`);
            sheen.addColorStop(1, 'rgba(255, 60, 96, 0)');
            ctx.fillStyle = sheen;
            ctx.fillRect(0, 0, W, H);

            const sweepPhase = (time * 0.26) % 1;
            if (sweepPhase < 0.35) {
                const sx = -80 + (sweepPhase / 0.35) * 580;
                const sg = ctx.createLinearGradient(sx - 50, 0, sx + 50, 124);
                sg.addColorStop(0, 'rgba(255,240,244,0)');
                sg.addColorStop(0.5, 'rgba(255,232,238,0.34)');
                sg.addColorStop(1, 'rgba(255,240,244,0)');
                ctx.fillStyle = sg;
                ctx.fillRect(0, 0, W, H);
            }

            S.tracePoly(ctx, inner);
            ctx.strokeStyle = 'rgba(246, 224, 166, 0.56)';
            ctx.lineWidth = 0.9;
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(16, 62); ctx.lineTo(404, 62);
            ctx.strokeStyle = 'rgba(255, 186, 202, 0.32)';
            ctx.lineWidth = 0.85;
            ctx.stroke();
            S.drawDiamond(ctx, 42, 62, 6, 3.2, 'rgba(248, 228, 174, 0.82)');
            S.drawDiamond(ctx, 378, 62, 6, 3.2, 'rgba(248, 228, 174, 0.82)');
            ctx.restore();

            for (let i = 0; i < outer.length; i += 1) {
                const a = outer[i];
                const b = outer[(i + 1) % outer.length];
                S.strokeTapered(ctx, a[0], a[1], b[0], b[1], 1.1, 1.5, '#31030e');
            }
            ctx.strokeStyle = pal.ringOuter;
            ctx.lineWidth = 1.05;
            ctx.lineCap = 'round';
            ctx.beginPath(); ctx.moveTo(292, 24); ctx.lineTo(318, 15); ctx.lineTo(340, 15); ctx.stroke();
            ctx.beginPath(); ctx.arc(344, 15, 2.3, 0, S.TAU); ctx.fillStyle = pal.ruby; ctx.fill();
            ctx.beginPath(); ctx.moveTo(128, 100); ctx.lineTo(102, 109); ctx.lineTo(80, 109); ctx.stroke();
            ctx.beginPath(); ctx.arc(76, 109, 2.3, 0, S.TAU); ctx.fillStyle = pal.gold; ctx.fill();
            S.drawStarFlare(ctx, 210, 23, 6.5 + hover * 3, 2.2, '#fff6f8', 0.85);
        };

        return { render };
    };

    // ---------- 实时双弦声纹丝带 Canvas 渲染器 ----------
    const createSilkWaveRenderer = (canvas, opts = {}) => {
        const bare = !!opts.bare;
        if (!canvas || typeof canvas.getContext !== 'function') {
            return { render() {} };
        }
        const ctx = canvas.getContext('2d');
        const W = 520;
        const H = 22;

        const render = (time = 0, energy = 0, playing = false, chime = 0, spectrum = null) => {
            const S = getS();
            const dpr = Math.min(2, global.devicePixelRatio || 1);
            const tw = Math.round(W * dpr);
            const th = Math.round(H * dpr);
            if (canvas.width !== tw || canvas.height !== th) {
                canvas.width = tw;
                canvas.height = th;
            }
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.clearRect(0, 0, W, H);

            const light = S.isLight();
            const pal = S.getPalette(light, false);
            const cy = H * 0.5;
            if (!bare) S.drawDiamond(ctx, 4.5, cy, 3.6, 3.6, pal.ruby);

            const amp = playing ? (2.2 + energy * 6.2 + chime * 4.5) : (chime * 5.2);
            const specLen = spectrum && spectrum.length ? spectrum.length : 0;

            if (amp > 0.25) {
                ctx.beginPath();
                for (let x = 14; x <= W; x += 4) {
                    const t = (x - 14) / (W - 14);
                    const env = Math.sin(t * Math.PI) * (1 - t * 0.35);
                    const y = cy + Math.sin(t * 14 - time * 3.1 + 1.1) * amp * 0.58 * env;
                    if (x === 14) ctx.moveTo(x, y);
                    else ctx.lineTo(x, y);
                }
                const gGold = ctx.createLinearGradient(14, 0, W, 0);
                gGold.addColorStop(0, pal.gold);
                gGold.addColorStop(0.65, light ? 'rgba(184, 144, 62, 0.45)' : 'rgba(223, 192, 118, 0.52)');
                gGold.addColorStop(1, 'rgba(184, 144, 62, 0)');
                ctx.strokeStyle = gGold;
                ctx.lineWidth = 0.85;
                ctx.stroke();
            }

            if (bare && amp <= 0.1) return;
            ctx.beginPath();
            for (let x = 14; x <= W; x += 3) {
                const t = (x - 14) / (W - 14);
                const env = Math.sin(t * Math.PI) * (1 - t * 0.22);
                let specBoost = 1;
                if (playing && specLen) {
                    const idx = Math.floor(t * Math.min(28, specLen - 1));
                    const raw = Number(spectrum[idx]) || 0;
                    specBoost = 0.55 + Math.min(1, raw > 1.5 ? raw / 255 : raw) * 0.95;
                }
                const wave = amp > 0.1
                    ? (Math.sin(t * 18 - time * 4.2) * 0.72 + Math.sin(t * 31 + time * 2.7) * 0.28) * amp * env * specBoost
                    : 0;
                const y = cy + wave;
                if (x === 14) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
            }
            const gMain = ctx.createLinearGradient(14, 0, W, 0);
            if (bare) {
                gMain.addColorStop(0, 'rgba(0, 0, 0, 0)');
                gMain.addColorStop(0.5, pal.ruby);
                gMain.addColorStop(1, 'rgba(0, 0, 0, 0)');
            } else {
                gMain.addColorStop(0, pal.ruby);
                gMain.addColorStop(0.45, pal.gold);
                gMain.addColorStop(1, light ? 'rgba(26, 24, 22, 0.18)' : 'rgba(242, 238, 231, 0.22)');
            }
            ctx.strokeStyle = gMain;
            ctx.lineWidth = 1.15;
            ctx.stroke();
        };

        return { render };
    };

    const buildCelestialBackdropSvg = () => getS().buildCelestialBackdropSvg();
    const buildCrystalAnchorSvg = () => '<svg class="pm-crystal-svg" viewBox="0 0 560 660" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><g class="pm-circuits"></g><g class="pm-ring-vernier"></g><g class="pm-ring-outer"></g><g class="pm-ring-inner"><g class="pm-harmonic-halo"></g></g><g class="pm-ruby-core"></g><g class="pm-filigree"></g></svg>';
    const buildDiamondButtonSvg = () => '<svg class="pm-cta-svg" viewBox="0 0 420 124" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><polygon points="210,8 404,62 210,116 16,62"/></svg>';
    const buildViewBlueprintSvg = () => '<svg class="pm-bp-svg" viewBox="0 0 64 36" fill="none" aria-hidden="true"><polygon points="32,4 44,18 32,32 20,18"/></svg>';

    global.MusicPrismCrystal = Object.freeze({
        ORBIT_SLOT_COUNT: ORBIT_SLOTS.length,
        orbitAngleAt,
        spinDeltaToFront,
        wrapPi,
        buildCelestialBackdropSvg,
        buildCrystalAnchorSvg,
        buildDiamondButtonSvg,
        buildViewBlueprintSvg,
        createCrystalStageCanvas,
        createRubyButtonRenderer,
        createSilkWaveRenderer
    });
})(window);
