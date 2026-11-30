// Musicmodules/music-archive/prism-mirror-sprites.js
// 「晶簇水镜」（Prism Mirror）Live2D 多部件独立 2× HiDPI 手绘水彩/墨线图集生成器。
// - 100% 纯代码零外部图片：主晶簇是 17 枚从剑身下段焦点向外迸开的独立冰晶柱（各含「全彩水彩」与「素墨银灰」双版本）、
//   1 枚 18 切面内火绯红宝石晶核、1 组三层立体古金新艺术丝线圣匣，以及底部水镜倒影幻影。
// - 每个部件均自带独立 Z 深度、呼吸相位、悬停/节拍微绽方向与锚点，支持：
//   1) 主台 Live2D 级多层次 3D 视差悬浮、弹簧滞后与花瓣微绽；
//   2) 歌单工作区「晶簇解构 → 3D 倾斜天文星环轨道」丝滑同空间变形。
(function (global) {
    'use strict';

    const TAU = Math.PI * 2;
    const isLight = () => typeof document !== 'undefined' && document.body?.classList?.contains('light-theme');

    // 生成的冰晶内景与红宝石内火纹理：异步载入，载好后由舞台重新烘焙部件（载不到就保持纯矢量）
    const TEX_DIR = (() => { try { return new URL('prism-assets/', global.document.currentScript.src).href; } catch (_) { return 'music-archive/prism-assets/'; } })();
    const tex = { ice: null, ruby: null, hero: null };
    const sword = { naturalWidth: 335, naturalHeight: 1220, parts: [
        ['ice-back',0,0,-1], ['ice-front',8,105,1], ['blade',17,7,0], ['eye',162,245,0]
    ].map(([id,x,y,depth]) => ({id,x,y,depth})), ready: 0 };
    const loadTextures = () => {
        if (tex.ice || typeof global.Image !== 'function') return;
        for (const part of sword.parts) {
            const img = part.img = new global.Image(); img.decoding = 'async';
            img.onload = () => { sword.ready++; }; img.src = `${TEX_DIR}sword-${part.id}.webp`;
        }
        ['ice', 'ruby', 'hero'].forEach((k) => {
            const im = new global.Image();
            im.decoding = 'async';
            im.onload = () => { im.pmReady = true; };
            im.src = `${TEX_DIR}${k}-tex.webp`;
            tex[k] = im;
        });
    };
    const texturesReady = () => !!(tex.ice?.pmReady && tex.ruby?.pmReady);
    // 镜面页的整体原画晶簇（剑冠造型）；轨道页仍用可拆的矢量部件
    const heroImage = () => sword.ready === sword.parts.length ? sword : (tex.hero?.pmReady ? tex.hero : null);
    // 贴图只画一次：放在软件画布上生成，里面的渐变和阴影模糊就不用显卡各编一条着色器，首屏少卡一截
    const SOFT = { willReadFrequently: true };

    // 径向光晕同理：烘成一张贴图再贴。直接在画面里用渐变填，每种「渐变 × 形状 × 透明度」都要显卡另编一条着色器
    // stops 写成 [位置, 颜色, 位置, 颜色…]；inner 是内圆半径占外圆的比例；path 在半径为 1 的坐标里描出要填的形状
    const glowCache = new Map();
    const drawGlow = (ctx, key, stops, x, y, rx, ry = rx, inner = 0, path = null) => {
        let c = glowCache.get(key);
        if (!c) {
            c = document.createElement('canvas');
            c.width = c.height = 256;
            const g2 = c.getContext('2d', SOFT);
            g2.translate(128, 128);
            g2.scale(128, 128);
            const g = g2.createRadialGradient(0, 0, inner, 0, 0, 1);
            const list = stops();
            for (let i = 0; i < list.length; i += 2) g.addColorStop(list[i], list[i + 1]);
            g2.fillStyle = g;
            if (path) { g2.beginPath(); path(g2); g2.fill(); } else g2.fillRect(-1, -1, 2, 2);
            glowCache.set(key, c);
        }
        ctx.drawImage(c, x - rx, y - ry, rx * 2, ry * 2);
    };
    const starPath = (g) => {
        g.moveTo(-1, 0); g.lineTo(0, -0.035); g.lineTo(1, 0); g.lineTo(0, 0.035); g.closePath();
        g.moveTo(0, -0.435); g.lineTo(0.028, 0); g.lineTo(0, 0.435); g.lineTo(-0.028, 0); g.closePath();
        g.moveTo(0.078, 0); g.arc(0, 0, 0.078, 0, TAU);
    };

    // 纹理按部件在原画里的世界坐标取样，相邻晶柱各拿到不同的一块，拼起来是同一块冰
    const paintTexture = (ctx, img, x, y, w, h, worldW, alpha, mode, filter) => {
        if (!img?.pmReady) return;
        const k = img.naturalWidth / worldW;
        const sx = Math.max(0, x * k);
        const sy = Math.max(0, y * k);
        const sw = Math.min(img.naturalWidth - sx, w * k);
        const sh = Math.min(img.naturalHeight - sy, h * k);
        if (sw <= 1 || sh <= 1) return;
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.globalCompositeOperation = mode;
        if (filter) ctx.filter = filter;
        ctx.drawImage(img, sx, sy, sw, sh, x, y, sw / k, sh / k);
        ctx.restore();
    };

    // ---------- 压感手绘毛笔/钢笔墨线（两头尖细、中段锋利饱满） ----------
    const strokeTapered = (ctx, x1, y1, x2, y2, w1, w2, color) => {
        const dx = x2 - x1;
        const dy = y2 - y1;
        const len = Math.hypot(dx, dy);
        if (len < 0.5) return;
        const nx = -dy / len;
        const ny = dx / len;
        const mx = (x1 + x2) * 0.5;
        const my = (y1 + y2) * 0.5;
        const wm = Math.max(w1, w2) * 1.05;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(x1 + nx * w1 * 0.5, y1 + ny * w1 * 0.5);
        ctx.quadraticCurveTo(mx + nx * wm * 0.5, my + ny * wm * 0.5, x2 + nx * w2 * 0.5, y2 + ny * w2 * 0.5);
        ctx.lineTo(x2 - nx * w2 * 0.5, y2 - ny * w2 * 0.5);
        ctx.quadraticCurveTo(mx - nx * wm * 0.5, my - ny * wm * 0.5, x1 - nx * w1 * 0.5, y1 - ny * w1 * 0.5);
        ctx.closePath();
        ctx.fill();
    };

    const tracePoly = (ctx, pts) => {
        ctx.beginPath();
        ctx.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i][0], pts[i][1]);
        ctx.closePath();
    };

    const drawDiamond = (ctx, cx, cy, rx, ry, fill, stroke = '', lw = 0.8) => {
        ctx.beginPath();
        ctx.moveTo(cx, cy - ry);
        ctx.lineTo(cx + rx, cy);
        ctx.lineTo(cx, cy + ry);
        ctx.lineTo(cx - rx, cy);
        ctx.closePath();
        if (fill) { ctx.fillStyle = fill; ctx.fill(); }
        if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke(); }
    };

    const drawStarFlare = (ctx, cx, cy, rLong, rShort, color, alpha = 0.9) => {
        ctx.save();
        ctx.translate(cx, cy);
        ctx.globalAlpha = alpha;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(0, -rLong);
        ctx.quadraticCurveTo(rShort * 0.35, -rShort * 0.35, rLong * 0.82, 0);
        ctx.quadraticCurveTo(rShort * 0.35, rShort * 0.35, 0, rLong);
        ctx.quadraticCurveTo(-rShort * 0.35, rShort * 0.35, -rLong * 0.82, 0);
        ctx.quadraticCurveTo(-rShort * 0.35, -rShort * 0.35, 0, -rLong);
        ctx.closePath();
        ctx.fill();
        ctx.rotate(Math.PI / 4);
        ctx.globalAlpha = alpha * 0.55;
        ctx.beginPath();
        ctx.moveTo(0, -rLong * 0.52);
        ctx.lineTo(rShort * 0.25, 0);
        ctx.lineTo(0, rLong * 0.52);
        ctx.lineTo(-rShort * 0.25, 0);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
    };

    const getPalette = (light, mono = false) => {
        if (mono) {
            return light ? {
                ink: 'rgba(34, 38, 46, 0.72)',
                innerInk: 'rgba(46, 52, 62, 0.36)',
                wetEdge: 'rgba(138, 144, 152, 0.22)',
                crackLight: 'rgba(255, 255, 255, 0.86)',
                crackDark: 'rgba(68, 72, 80, 0.28)',
                rubyBleedStrong: 'rgba(120, 124, 132, 0.08)',
                rubyBleedSoft: 'rgba(140, 144, 150, 0.04)',
                white: '#ffffff',
                icePale: '#f1f2f4',
                iceCyan: '#d4d8de',
                iceDeep: '#8c929c',
                iceShadow: '#464b54',
                icePit: '#30343c',
                blushSoft: '#f4f4f6',
                blush: '#dce0e6',
                ringOuter: 'rgba(22, 20, 18, 0.84)',
                ringInner: 'rgba(22, 20, 18, 0.36)',
                ringGold: 'rgba(178, 138, 58, 0.58)',
                circuit: 'rgba(32, 29, 26, 0.56)',
                ruby: '#a81430',
                gold: '#b8903e',
                goldHi: '#fff0bc',
                goldDark: '#6b4d16'
            } : {
                ink: 'rgba(218, 226, 238, 0.62)',
                innerInk: 'rgba(196, 208, 224, 0.28)',
                wetEdge: 'rgba(148, 162, 182, 0.24)',
                crackLight: 'rgba(238, 244, 252, 0.72)',
                crackDark: 'rgba(24, 30, 42, 0.52)',
                rubyBleedStrong: 'rgba(130, 142, 160, 0.08)',
                rubyBleedSoft: 'rgba(110, 122, 140, 0.04)',
                white: '#dbe2ec',
                icePale: '#9aa6b8',
                iceCyan: '#606d80',
                iceDeep: '#323c4c',
                iceShadow: '#161c26',
                icePit: '#0e1218',
                blushSoft: '#aab4c4',
                blush: '#768294',
                ringOuter: 'rgba(236, 230, 220, 0.72)',
                ringInner: 'rgba(236, 230, 220, 0.32)',
                ringGold: 'rgba(222, 192, 120, 0.48)',
                circuit: 'rgba(224, 220, 214, 0.46)',
                ruby: '#e82d52',
                gold: '#dfc076',
                goldHi: '#fff5ce',
                goldDark: '#7a5a1e'
            };
        }
        return light ? {
            ink: 'rgba(22, 26, 34, 0.88)',
            innerInk: 'rgba(28, 38, 52, 0.34)',
            wetEdge: 'rgba(136, 182, 208, 0.16)',
            crackLight: 'rgba(255, 255, 255, 0.92)',
            crackDark: 'rgba(42, 62, 82, 0.24)',
            rubyBleedStrong: 'rgba(210, 42, 80, 0.22)',
            rubyBleedSoft: 'rgba(236, 134, 164, 0.09)',
            white: '#ffffff',
            icePale: 'rgba(244, 250, 254, 0.94)',
            iceCyan: 'rgba(176, 218, 236, 0.82)',
            iceDeep: '#5a84a4',
            iceShadow: '#2a4560',
            icePit: '#1c3048',
            blushSoft: 'rgba(252, 236, 243, 0.92)',
            blush: 'rgba(235, 194, 214, 0.78)',
            ringOuter: 'rgba(26, 24, 22, 0.74)',
            ringInner: 'rgba(26, 24, 22, 0.26)',
            ringGold: 'rgba(172, 136, 66, 0.44)',
            circuit: 'rgba(34, 31, 28, 0.48)',
            ruby: '#a2132e',
            gold: '#b89242',
            goldHi: '#fff2c4',
            goldDark: '#694b16'
        } : {
            ink: 'rgba(228, 238, 250, 0.74)',
            innerInk: 'rgba(216, 232, 248, 0.28)',
            wetEdge: 'rgba(110, 176, 218, 0.24)',
            crackLight: 'rgba(248, 252, 255, 0.90)',
            crackDark: 'rgba(14, 24, 38, 0.58)',
            rubyBleedStrong: 'rgba(238, 46, 86, 0.30)',
            rubyBleedSoft: 'rgba(210, 62, 102, 0.12)',
            white: '#f2f7fd',
            icePale: 'rgba(184, 210, 232, 0.92)',
            iceCyan: 'rgba(86, 140, 182, 0.84)',
            iceDeep: '#1b2e44',
            iceShadow: '#14263c',
            icePit: '#101c2e',
            blushSoft: 'rgba(226, 188, 208, 0.88)',
            blush: 'rgba(176, 114, 146, 0.78)',
            ringOuter: 'rgba(236, 230, 220, 0.62)',
            ringInner: 'rgba(236, 230, 220, 0.24)',
            ringGold: 'rgba(220, 190, 122, 0.38)',
            circuit: 'rgba(224, 220, 214, 0.40)',
            ruby: '#e82d52',
            gold: '#dfc076',
            goldHi: '#fff5ce',
            goldDark: '#7a5a1e'
        };
    };

    // 绘制单片手绘水彩冰晶柱到局部坐标（以部件自身中心为原点，便于独立旋转、缩放与轨道解构）
    const bakeCrystalPrismSprite = (spec, light, mono) => {
        const pal = getPalette(light, mono);
        const SCALE = 2;
        const PAD = 14;
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (let i = 0; i < spec.outline.length; i += 1) {
            const [x, y] = spec.outline[i];
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
        }
        const cx = (minX + maxX) * 0.5;
        const cy = (minY + maxY) * 0.5;
        const w = Math.ceil(maxX - minX + PAD * 2);
        const h = Math.ceil(maxY - minY + PAD * 2);
        const ox = minX - PAD;
        const oy = minY - PAD;

        const off = document.createElement('canvas');
        off.width = w * SCALE;
        off.height = h * SCALE;
        const ctx = off.getContext('2d', SOFT);
        ctx.scale(SCALE, SCALE);
        ctx.translate(-ox, -oy);

        // 0) 亮色下每根晶柱往右下落一层淡蓝的软影：叠在一起的晶柱分出前后，不再平贴在纸面上；
        // 深色下换成贴着轮廓的一圈冰蓝微光，晶柱自己在暗处发亮。
        // 只要影子不要本体：形状画在画布外，靠阴影偏移落回来
        ctx.save();
        if (light) ctx.shadowColor = mono ? 'rgba(60, 66, 78, 0.2)' : 'rgba(40, 84, 132, 0.34)';
        else ctx.shadowColor = mono ? 'rgba(150, 164, 184, 0.2)' : 'rgba(96, 176, 255, 0.36)';
        ctx.shadowBlur = 7 * SCALE;
        ctx.shadowOffsetX = (4000 + (light ? 3 : 0)) * SCALE;
        ctx.shadowOffsetY = (light ? 5.5 : 0) * SCALE;
        ctx.translate(-4000, 0);
        tracePoly(ctx, spec.outline);
        ctx.fillStyle = '#000';
        ctx.fill();
        ctx.restore();

        ctx.save();
        tracePoly(ctx, spec.outline);
        ctx.clip();

        // 1) 多切面水彩叠色与湿边积色
        for (let i = 0; i < spec.facets.length; i += 1) {
            const f = spec.facets[i];
            tracePoly(ctx, f.pts);
            const g = ctx.createLinearGradient(f.g[0], f.g[1], f.g[2], f.g[3]);
            for (let s = 0; s < f.stops.length; s += 1) {
                const tok = f.stops[s][1];
                g.addColorStop(f.stops[s][0], pal[tok] || tok);
            }
            ctx.fillStyle = g;
            ctx.fill();
            ctx.strokeStyle = pal.wetEdge;
            ctx.lineWidth = 1.6;
            ctx.stroke();
        }

        // 1.5) 冰晶内景：发丝裂纹、霜羽、气泡与折射光痕
        if (light) {
            paintTexture(ctx, tex.ice, ox, oy, w, h, 700, mono ? 0.16 : 0.2, 'multiply', mono ? 'invert(1) sepia(0.25) hue-rotate(170deg)' : 'invert(1) sepia(0.7) saturate(2.6) hue-rotate(168deg)');
            // 再叠一遍原色的霜纹：深色切面上是白霜，不是纸面上的灰渍
            if (!mono) paintTexture(ctx, tex.ice, ox, oy, w, h, 700, 0.28, 'screen', '');
        } else {
            paintTexture(ctx, tex.ice, ox, oy, w, h, 700, mono ? 0.34 : 0.62, 'screen', '');
        }

        // 2) 中央红宝石透射染红（仅彩色态可见）
        if (!mono && spec.rubyBleed) {
            const rb = spec.rubyBleed;
            const rg = ctx.createRadialGradient(rb[0], rb[1], 4, rb[0], rb[1], rb[2]);
            // 贴着剑的根部先映一圈剑身的金，往外才是绯红
            rg.addColorStop(0, light ? 'rgba(255, 214, 150, 0.7)' : 'rgba(255, 224, 160, 0.62)');
            rg.addColorStop(0.3, pal.rubyBleedStrong);
            rg.addColorStop(0.62, pal.rubyBleedSoft);
            rg.addColorStop(1, 'rgba(180,20,50,0)');
            ctx.fillStyle = rg;
            ctx.fillRect(ox, oy, w, h);
        }

        // 3) 内部折光高光丝带
        for (let i = 0; i < (spec.gleams || []).length; i += 1) {
            const gl = spec.gleams[i];
            tracePoly(ctx, gl.pts);
            ctx.fillStyle = gl.color;
            ctx.fill();
        }

        // 4) 纤细冰裂与切面脊线
        ctx.lineCap = 'round';
        for (let i = 0; i < (spec.cracks || []).length; i += 1) {
            const cr = spec.cracks[i];
            ctx.beginPath();
            ctx.moveTo(cr[0][0], cr[0][1]);
            for (let k = 1; k < cr.length; k += 1) ctx.lineTo(cr[k][0], cr[k][1]);
            ctx.strokeStyle = i % 2 === 0 ? pal.crackLight : pal.crackDark;
            ctx.lineWidth = i % 2 === 0 ? 0.9 : 0.65;
            ctx.stroke();
        }

        // 4.5) 朝剑一侧的棱映着剑的金：压在裁切里画，只留晶体内侧的半道，根部亮、往肩上收细
        if (!mono && spec.gild) {
            const [ga, gb] = spec.gild;
            strokeTapered(ctx, ga[0], ga[1], gb[0], gb[1], 5.2, 0.6, light ? 'rgba(226, 160, 48, 0.5)' : 'rgba(255, 222, 150, 0.46)');
            strokeTapered(ctx, ga[0], ga[1], ga[0] + (gb[0] - ga[0]) * 0.55, ga[1] + (gb[1] - ga[1]) * 0.55, 2.2, 0.3, light ? 'rgba(255, 244, 214, 0.8)' : 'rgba(255, 248, 226, 0.7)');
        }

        // 5) 暗面铜版阴刻排线
        if (spec.hatch) {
            ctx.strokeStyle = light ? 'rgba(18, 26, 36, 0.22)' : 'rgba(226, 238, 252, 0.16)';
            ctx.lineWidth = 0.65;
            for (let i = 0; i < spec.hatch.length; i += 1) {
                const seg = spec.hatch[i];
                ctx.beginPath(); ctx.moveTo(seg[0], seg[1]); ctx.lineTo(seg[2], seg[3]); ctx.stroke();
            }
        }
        ctx.restore();

        // 6) 精雕压感发丝墨线外框（告别厚重卡通描边，受光面极细 0.55px，暗折棱利落 1.15px）
        for (let i = 0; i < spec.outline.length; i += 1) {
            const a = spec.outline[i];
            const b = spec.outline[(i + 1) % spec.outline.length];
            const darkSide = (a[0] + b[0]) * 0.5 > cx;
            const w1 = i === 0 ? 0.32 : (darkSide ? 1.12 : 0.68);
            const w2 = i === spec.outline.length - 1 ? 0.32 : (darkSide ? 1.05 : 0.75);
            strokeTapered(ctx, a[0], a[1], b[0], b[1], w1, w2, pal.ink);
        }
        if (spec.ridges) {
            for (let i = 0; i < spec.ridges.length; i += 1) {
                const r = spec.ridges[i];
                // 主脊叠加一道极细纯白玻璃反光棱 + 一道发丝墨线，呈现锐利水晶玻璃折射感
                // 彩色态：主脊两侧各带一丝青、粉色散，像棱镜把光拆开
                if (!mono) {
                    strokeTapered(ctx, r[0] + 1.5, r[1], r[2] + 1.5, r[3], 0.3, 1.1, light ? 'rgba(70, 190, 236, 0.5)' : 'rgba(120, 226, 255, 0.5)');
                    strokeTapered(ctx, r[0] - 2.1, r[1], r[2] - 2.1, r[3], 0.3, 1, light ? 'rgba(244, 110, 168, 0.42)' : 'rgba(255, 150, 200, 0.42)');
                }
                strokeTapered(ctx, r[0] - 0.7, r[1], r[2] - 0.7, r[3], 0.35, 0.9, 'rgba(255, 255, 255, 0.78)');
                strokeTapered(ctx, r[0], r[1], r[2], r[3], 0.3, 0.65, pal.innerInk);
            }
        }

        return { canvas: off, w, h, ox, oy, cx, cy };
    };

    // 放射晶簇：所有晶柱从剑身下段的一个焦点向外迸开（按原始 560×660 基准坐标），不再左右两簇竖着夹住剑身。
    // 每行 [方向角°（正上为 0，顺时针为正）, 根部离焦点的距离, 长, 宽, Z 深度, 色调, 肩位]；z > 0.1 的压在剑身前
    const BURST_F = [284, 456];
    const BURST = [
        [-22, 34, 300, 62, -0.26, 'ice', 0.70],
        [14, 60, 210, 34, -0.34, 'deep', 0.72],
        [27, 28, 286, 52, -0.20, 'blush', 0.68],
        [-48, 18, 216, 64, -0.10, 'blush', 0.64],
        [52, 20, 300, 50, -0.05, 'ice', 0.74],
        [-61, 120, 130, 30, -0.50, 'deep', 0.60],
        [-78, 22, 250, 46, -0.42, 'ice', 0.70],
        [80, 24, 170, 56, -0.38, 'blush', 0.62],
        [70, 214, 90, 24, -0.52, 'ice', 0.55],
        [-101, 36, 200, 34, -0.50, 'deep', 0.78],
        [104, 30, 262, 38, -0.46, 'deep', 0.76],
        [-36, 150, 120, 20, -0.60, 'ice', 0.70],
        [38, 170, 110, 18, -0.58, 'deep', 0.70],
        [-128, 16, 160, 46, -0.02, 'ice', 0.62],
        [133, 18, 120, 44, 0.02, 'blush', 0.60],
        [-160, 12, 86, 32, 0.26, 'blush', 0.58],
        [165, 12, 100, 30, 0.30, 'ice', 0.60],
        // 加量：下半圈和两侧补满（只往后追加，前面的序号被星环槽位引用）
        [-116, 26, 232, 38, -0.30, 'blush', 0.72],
        [119, 30, 204, 34, -0.28, 'ice', 0.70],
        [-144, 14, 140, 38, 0.14, 'ice', 0.66],
        [149, 14, 132, 34, 0.18, 'deep', 0.64],
        [-95, 30, 132, 28, -0.47, 'blush', 0.74],
        [92, 34, 176, 30, -0.44, 'ice', 0.72],
        [-64, 26, 268, 34, -0.33, 'ice', 0.72],
        [66, 36, 236, 30, -0.40, 'deep', 0.74],
        [-109, 226, 62, 20, -0.55, 'ice', 0.60],
        [112, 252, 58, 18, -0.55, 'blush', 0.60],
        // 左上那片比右上空：在短绯柱背后补一枚深色长柱，把左右两翼的分量拉平
        [-46, 44, 268, 40, -0.31, 'deep', 0.73],
        // 剑右边有一枚贴身的深色短柱，左边补一枚冰色的，剑像被两边夹着托起来
        [-11, 66, 176, 28, -0.36, 'ice', 0.72]
    ];
    const BURST_TONES = {
        ice: [['blushSoft', 'icePale', 'white'], ['icePale', 'iceCyan'], ['iceCyan', 'iceDeep'], ['white', 'icePale'], ['icePale', 'iceCyan'], ['iceDeep', 'iceShadow']],
        blush: [['blush', 'blushSoft', 'white'], ['blush', 'icePale'], ['blush', 'iceCyan', 'iceDeep'], ['white', 'blushSoft'], ['blushSoft', 'iceCyan'], ['iceCyan', 'iceDeep']],
        deep: [['iceCyan', 'icePale', 'white'], ['iceDeep', 'iceCyan'], ['iceShadow', 'iceDeep'], ['icePale', 'white'], ['iceCyan', 'iceDeep'], ['iceShadow', 'icePit']]
    };
    const makeBurstSpec = (row, i) => {
        const [deg, r0, len, wid, z, tone, sh] = row;
        const a = deg * Math.PI / 180;
        const dx = Math.sin(a);
        const dy = -Math.cos(a);
        // 横向单位向量朝向左上方的天光：v > 0 的一侧受光，全簇明暗统一
        const lit = Math.cos(a) * -0.55 + Math.sin(a) * -0.83 < 0 ? -1 : 1;
        const nx = Math.cos(a) * lit;
        const ny = Math.sin(a) * lit;
        const h = (Math.sin((i + 1) * 12.9898) * 43758.5453) % 1;
        const j = h - Math.floor(h) - 0.5;
        const P = (u, v) => [
            Math.round((BURST_F[0] + dx * (r0 + u * len) + nx * v * wid) * 10) / 10,
            Math.round((BURST_F[1] + dy * (r0 + u * len) + ny * v * wid) * 10) / 10
        ];
        const stops = (list) => list.map((c, k) => [list.length > 1 ? k / (list.length - 1) : 0, c]);
        const face = (pts, from, to, list) => ({ pts, g: [from[0], from[1], to[0], to[1]], stops: stops(list) });
        const T = P(1, j * 0.44);
        const Sa = P(sh - 0.04 + j * 0.08, 0.5);
        const Sb = P(sh + 0.05 - j * 0.08, -0.5);
        const Ba = P(0.07, 0.2);
        const Bp = P(0, -0.02);
        const Bb = P(0.1, -0.25);
        const R = P(sh + 0.01, 0.1 + j * 0.2);
        const tn = BURST_TONES[tone];
        const wide = wid >= 44;
        const Q = P(sh + 0.035, -0.24);
        const Bc = P(0.05, -0.12);
        const facets = [face([Ba, Sa, R, Bp], Bp, Sa, tn[0])];
        if (wide) {
            facets.push(face([Bp, R, Q, Bc], Bp, Q, tn[1]), face([Bc, Q, Sb, Bb], Bb, Sb, tn[2]));
            facets.push(face([Sa, T, R], Sa, T, tn[3]), face([R, T, Q], R, T, tn[4]), face([Q, T, Sb], Sb, T, tn[5]));
        } else {
            facets.push(face([Bp, R, Sb, Bb], Bb, Sb, tn[2]));
            facets.push(face([Sa, T, R], Sa, T, tn[3]), face([R, T, Sb], Sb, T, tn[5]));
        }
        const ridges = [[Bp[0], Bp[1], R[0], R[1]], [R[0], R[1], T[0], T[1]]];
        if (wide) ridges.push([Bc[0], Bc[1], Q[0], Q[1]], [Q[0], Q[1], T[0], T[1]]);
        const mix = (p, q, t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
        const hatch = [];
        for (let k = 0; wide && k < 4; k += 1) {
            const s = mix(Sb, T, 0.14 + k * 0.13);
            const e = mix(s, wide ? Q : R, 0.34);
            hatch.push([s[0], s[1], e[0], e[1]]);
        }
        const reach = r0 + len;
        return {
            id: `burst${i}`, z, ang: a, len, phase: (i * 1.7) % TAU,
            // 后加的那批里压在后排的：不单独扫流光、不闪晶尖，省下每帧的离屏合成
            lite: i > 16 && z < -0.25,
            bloom: [dx * (8 + reach * 0.07), dy * (8 + reach * 0.07)],
            orbitScale: Math.min(0.78, (84 + wid * 0.4) / len),
            tip: T,
            outline: [T, Sa, Ba, Bp, Bb, Sb],
            facets,
            gleams: [
                { pts: [P(0.16, 0.13), P(sh * 0.55, 0.33), P(sh * 0.94, 0.42), P(sh * 0.7, 0.2)], color: 'rgba(255,255,255,0.46)' },
                { pts: [P(sh + 0.04, 0.3), P(0.97, j * 0.44 + 0.03), P(sh + 0.08, 0.14)], color: 'rgba(255,255,255,0.34)' }
            ],
            cracks: [[P(0.27, 0.3), P(0.36, 0.02), P(0.5, -0.2)], [P(0.54, 0.12), P(0.65, -0.1)]],
            hatch,
            // 朝着剑的那条棱：夹着剑身的上半圈晶柱，从根到肩映一线剑的金光
            gild: Math.abs(deg) < 76 ? ((dx > 0 ? -lit : lit) > 0 ? [Ba, Sa] : [Bb, Sb]) : null,
            ridges,
            rubyBleed: [BURST_F[0], BURST_F[1], 128]
        };
    };
    const PRISM_SPECS = BURST.map(makeBurstSpec);

    // 迸发芯：part 0 画在晶柱之后，一圈长短不一的细光楔从焦点射出（一条路径、一个径向渐变）；
    // part 1 画在背景晶柱之上、长剑之下，焦点处的暖光把晶柱根部照亮。e 是绽开量（节拍 / 悬停 / 点击）
    const BURST_RAYS = [];
    for (let i = 0; i < 26; i += 1) {
        const h = Math.sin((i + 1) * 78.233) * 43758.5453;
        const r = h - Math.floor(h);
        BURST_RAYS.push([(i + r * 0.8) / 26 * TAU, 150 + r * 190, 0.007 + ((r * 7) % 1) * 0.015, i * 2.4]);
    }
    const drawBurstCore = (ctx, x, y, k, e, time, light, part) => {
        if (k < 0.02) return;
        ctx.save();
        ctx.translate(x, y);
        ctx.globalCompositeOperation = light ? 'source-over' : 'lighter';
        if (part === 2) {
            // 剑身穿过焦点处的一枚星芒：横向长、纵向短，压在剑上，让剑和晶簇像被同一道光连着
            const br = 0.86 + Math.sin(time * 1.3) * 0.14 + e * 0.5;
            ctx.globalAlpha = k * Math.min(1, 0.62 + e * 0.4);
            drawGlow(ctx, 'star' + light, () => [0, 'rgba(255,255,255,0.95)', 0.16, light ? 'rgba(255,214,150,0.9)' : 'rgba(255,226,214,0.7)',
                0.42, light ? 'rgba(236,84,122,0.62)' : 'rgba(255,170,196,0.36)', 1, light ? 'rgba(236,84,122,0)' : 'rgba(255,170,196,0)'], 0, 0, 46 * br, 46 * br, 0, starPath);
        } else if (part) {
            ctx.globalAlpha = k * Math.min(1, 0.84 + e * 0.3);
            drawGlow(ctx, 'core' + light, () => [0, light ? 'rgba(255,255,255,0.95)' : 'rgba(255,246,236,0.95)', 0.16, light ? 'rgba(255,232,214,0.72)' : 'rgba(255,214,188,0.62)',
                0.42, light ? 'rgba(255,200,216,0.34)' : 'rgba(255,130,166,0.3)', 1, 'rgba(240,60,100,0)'], 0, 0, 78 + e * 30);
        } else {
            ctx.globalAlpha = k;
            if (!light) {
                // 深色下晶根之间的缝会露出夜色，在最亮的焦点上读成一枚黑星：垫一团暖光，缝里透出来的是火不是洞
                ctx.globalCompositeOperation = 'source-over';
                drawGlow(ctx, 'focus', () => [0, 'rgba(255,226,222,0.9)', 0.5, 'rgba(255,150,184,0.62)', 1, 'rgba(255,120,160,0)'], 0, 0, 56);
                ctx.globalCompositeOperation = 'lighter';
            }
            ctx.beginPath();
            for (let i = 0; i < BURST_RAYS.length; i += 1) {
                const [a, len, w, ph] = BURST_RAYS[i];
                const l = len * (0.82 + Math.sin(time * 0.9 + ph) * 0.18 + e * 0.3);
                ctx.moveTo(Math.sin(a) * 10, -Math.cos(a) * 10);
                ctx.lineTo(Math.sin(a - w) * l * 0.36, -Math.cos(a - w) * l * 0.36);
                ctx.lineTo(Math.sin(a) * l, -Math.cos(a) * l);
                ctx.lineTo(Math.sin(a + w) * l * 0.36, -Math.cos(a + w) * l * 0.36);
                ctx.closePath();
            }
            ctx.clip();
            drawGlow(ctx, 'ray' + light, () => [0, light ? 'rgba(190,40,72,0.42)' : 'rgba(255,232,238,0.6)', 0.4, light ? 'rgba(96,150,190,0.2)' : 'rgba(170,210,255,0.2)', 1, 'rgba(170,210,255,0)'], 0, 0, 350);
        }
        ctx.restore();
    };

    // 迸发的冲击环：晶柱弹出去的那一刻，一圈细光从焦点推开，环前带着几道短光屑；只描边，不用渐变
    const drawBurstWave = (ctx, x, y, bt, k, light) => {
        const t = (bt - 0.17) / 0.62;
        if (t <= 0 || t >= 1 || k < 0.02) return;
        const ease = 1 - Math.pow(1 - t, 3);
        const fade = (1 - t) * (1 - t) * k;
        ctx.save();
        ctx.translate(x, y);
        ctx.globalCompositeOperation = light ? 'source-over' : 'lighter';
        ctx.lineCap = 'round';
        for (let n = 0; n < 2; n += 1) {
            const r = 36 + ease * (n ? 300 : 390);
            ctx.globalAlpha = fade * (n ? (light ? 0.5 : 0.3) : (light ? 0.9 : 0.62));
            ctx.strokeStyle = n ? (light ? 'rgb(96,150,190)' : 'rgb(170,214,255)') : (light ? 'rgb(214,58,100)' : 'rgb(255,236,240)');
            ctx.lineWidth = n ? 1 : 1.2 + (1 - t) * (light ? 4.6 : 3.4);
            ctx.beginPath();
            ctx.arc(0, 0, r, 0, TAU);
            if (!n) {
                for (let i = 0; i < BURST_RAYS.length; i += 2) {
                    const a = BURST_RAYS[i][0];
                    const l = 10 + BURST_RAYS[i][1] * 0.11 * (1 - t);
                    ctx.moveTo(Math.sin(a) * (r + 7), -Math.cos(a) * (r + 7));
                    ctx.lineTo(Math.sin(a) * (r + 7 + l), -Math.cos(a) * (r + 7 + l));
                }
            }
            ctx.stroke();
        }
        ctx.restore();
    };

    // 烘焙 18 切面绯红宝石晶核独立精灵（z = 0.56，具备最强 Live2D 立体景深）
    const bakeRubySprite = () => {
        const SCALE = 2;
        const ox = 230;
        const oy = 228;
        const w = 112;
        const h = 208;
        const off = document.createElement('canvas');
        off.width = w * SCALE;
        off.height = h * SCALE;
        const ctx = off.getContext('2d', SOFT);
        ctx.scale(SCALE, SCALE);
        ctx.translate(-ox, -oy);

        const rubyPts = [[284, 248], [318, 314], [303, 390], [276, 415], [252, 366], [255, 294]];
        ctx.save();
        ctx.shadowColor = 'rgba(42, 2, 12, 0.44)';
        ctx.shadowBlur = 16;
        ctx.shadowOffsetY = 4;
        tracePoly(ctx, rubyPts);
        ctx.fillStyle = '#520415';
        ctx.fill();
        ctx.restore();

        ctx.save();
        tracePoly(ctx, rubyPts);
        ctx.clip();
        const rubyFacets = [
            { p: [[284, 248], [318, 314], [303, 390], [276, 415], [252, 366], [255, 294]], c: ['#9a0d2a', '#480312', 252, 250, 316, 414] },
            { p: [[284, 248], [298, 298], [272, 312], [255, 294]], c: ['#ff9ab0', '#d81b41', 260, 252, 294, 312] },
            { p: [[284, 248], [272, 312], [286, 288]], c: ['#ffd0dc', '#f03e62', 274, 248, 286, 304] },
            { p: [[284, 248], [318, 314], [298, 298]], c: ['#b81334', '#630519', 286, 250, 318, 314] },
            { p: [[272, 312], [298, 298], [294, 356], [268, 364]], c: ['#f4345a', '#9c0d29', 270, 304, 296, 364] },
            { p: [[274, 315], [294, 304], [286, 338], [271, 344]], c: ['#ff7895', '#cc163a', 274, 304, 290, 344] },
            { p: [[255, 294], [272, 312], [268, 364], [252, 366]], c: ['#d91d43', '#7a0920', 252, 296, 272, 366] },
            { p: [[298, 298], [318, 314], [303, 390], [294, 356]], c: ['#6e061b', '#260109', 294, 298, 316, 388] },
            { p: [[252, 366], [268, 364], [282, 388], [276, 415]], c: ['#c4173b', '#4d0414', 258, 364, 282, 414] },
            { p: [[268, 364], [294, 356], [282, 388]], c: ['#ff5375', '#8a0b24', 270, 356, 292, 388] },
            { p: [[294, 356], [303, 390], [276, 415], [282, 388]], c: ['#520415', '#1d0107', 280, 358, 302, 414] }
        ];
        for (let i = 0; i < rubyFacets.length; i += 1) {
            const rf = rubyFacets[i];
            tracePoly(ctx, rf.p);
            const g = ctx.createLinearGradient(rf.c[2], rf.c[3], rf.c[4], rf.c[5]);
            g.addColorStop(0, rf.c[0]);
            g.addColorStop(1, rf.c[1]);
            ctx.fillStyle = g;
            ctx.fill();
            ctx.strokeStyle = 'rgba(42, 2, 10, 0.36)';
            ctx.lineWidth = 0.7;
            ctx.stroke();
        }
        // 红宝石内火：多重切面反光与丝状包体
        paintTexture(ctx, tex.ruby, ox, oy, w, h, 380, 0.9, 'soft-light', '');
        paintTexture(ctx, tex.ruby, ox, oy, w, h, 380, 0.16, 'screen', '');
        strokeTapered(ctx, 272, 312, 298, 298, 0.5, 1.2, 'rgba(255, 224, 232, 0.88)');
        strokeTapered(ctx, 284, 250, 272, 312, 0.4, 0.9, 'rgba(255, 200, 214, 0.72)');
        strokeTapered(ctx, 268, 364, 282, 388, 0.4, 0.85, 'rgba(255, 152, 174, 0.65)');
        ctx.restore();

        for (let i = 0; i < rubyPts.length; i += 1) {
            const a = rubyPts[i];
            const b = rubyPts[(i + 1) % rubyPts.length];
            strokeTapered(ctx, a[0], a[1], b[0], b[1], 1.1, 1.5, '#2b020b');
        }
        return { canvas: off, w, h, ox, oy, cx: 284, cy: 332 };
    };

    // 烘焙三道金属立体古金新艺术丝线圣匣独立精灵（z = 0.78，带 Live2D 弹簧微滞后，环抱红宝石呼吸）
    const bakeFiligreeSprite = (light) => {
        const pal = getPalette(light, false);
        const SCALE = 2;
        const ox = 216;
        const oy = 194;
        const w = 136;
        const h = 248;
        const off = document.createElement('canvas');
        off.width = w * SCALE;
        off.height = h * SCALE;
        const ctx = off.getContext('2d', SOFT);
        ctx.scale(SCALE, SCALE);
        ctx.translate(-ox, -oy);

        const drawGoldRibbon = (drawFn, lw) => {
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            ctx.save();
            ctx.translate(0.9, 1.1);
            drawFn();
            ctx.strokeStyle = pal.goldDark;
            ctx.lineWidth = lw + 1.0;
            ctx.stroke();
            ctx.restore();
            const gg = ctx.createLinearGradient(236, 210, 328, 430);
            gg.addColorStop(0, pal.goldHi);
            gg.addColorStop(0.35, pal.gold);
            gg.addColorStop(0.7, pal.goldDark);
            gg.addColorStop(1, pal.goldHi);
            drawFn();
            ctx.strokeStyle = gg;
            ctx.lineWidth = lw;
            ctx.stroke();
            drawFn();
            ctx.strokeStyle = 'rgba(255, 248, 214, 0.78)';
            ctx.lineWidth = Math.max(0.55, lw * 0.3);
            ctx.stroke();
        };

        drawGoldRibbon(() => {
            ctx.beginPath(); ctx.moveTo(284, 210); ctx.bezierCurveTo(291, 228, 278, 246, 284, 264);
        }, 1.5);
        drawGoldRibbon(() => {
            ctx.beginPath(); ctx.moveTo(284, 222);
            ctx.bezierCurveTo(270, 242, 258, 256, 247, 278);
            ctx.bezierCurveTo(234, 300, 232, 328, 249, 344);
            ctx.bezierCurveTo(256, 350, 262, 342, 257, 334);
        }, 1.65);
        drawGoldRibbon(() => {
            ctx.beginPath(); ctx.moveTo(285, 238);
            ctx.bezierCurveTo(306, 254, 322, 280, 324, 310);
            ctx.bezierCurveTo(326, 338, 311, 362, 294, 378);
        }, 1.55);
        drawGoldRibbon(() => {
            ctx.beginPath(); ctx.moveTo(244, 308);
            ctx.bezierCurveTo(246, 346, 262, 388, 277, 420);
            ctx.bezierCurveTo(292, 398, 322, 358, 328, 328);
            ctx.bezierCurveTo(331, 314, 321, 304, 314, 312);
        }, 1.75);
        drawGoldRibbon(() => {
            ctx.beginPath(); ctx.moveTo(254, 286); ctx.bezierCurveTo(234, 292, 228, 312, 238, 326);
        }, 1.05);
        drawGoldRibbon(() => {
            ctx.beginPath(); ctx.moveTo(316, 274); ctx.bezierCurveTo(332, 282, 336, 300, 326, 314);
        }, 1.0);

        drawDiamond(ctx, 284, 210, 4.6, 9.2, pal.goldHi, pal.goldDark, 0.9);
        drawDiamond(ctx, 284, 210, 2.2, 4.8, pal.ruby);
        drawDiamond(ctx, 245, 308, 3.2, 3.2, pal.goldHi, pal.goldDark, 0.75);
        drawDiamond(ctx, 324, 312, 3.0, 3.0, pal.goldHi, pal.goldDark, 0.75);

        return { canvas: off, w, h, ox, oy, cx: 284, cy: 332 };
    };

    const buildLive2DSprites = (light) => {
        const prisms = PRISM_SPECS.map((spec) => ({
            id: spec.id,
            z: spec.z,
            bloom: spec.bloom,
            phase: spec.phase,
            orbitScale: spec.orbitScale,
            ang: spec.ang,
            len: spec.len,
            lite: spec.lite,
            tip: spec.tip,
            color: bakeCrystalPrismSprite(spec, light, false),
            mono: bakeCrystalPrismSprite(spec, light, true)
        }));
        loadTextures();
        return {
            texed: texturesReady(),
            prisms,
            ruby: bakeRubySprite(),
            filigree: bakeFiligreeSprite(light)
        };
    };

    // 极克制的微距宣纸留白暗纹（只保留一丝呼吸感，告别满屏喧宾夺主的同心靶环和多余叉线）
    const buildCelestialBackdropSvg = () => `
<svg class="pm-celestial-bg" viewBox="0 0 1440 900" preserveAspectRatio="xMidYMid slice" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <g stroke="var(--pr-chart-line)" stroke-width="0.75">
    <circle cx="380" cy="450" r="460" stroke-dasharray="220 46 32 42" stroke-opacity="0.55"/>
    <line x1="0" y1="450" x2="1440" y2="450" stroke-opacity="0.28" stroke-dasharray="4 16"/>
  </g>
</svg>`;
    let bladeMask, bladeStrip;
    function drawSwordLight(ctx, part, x, y, time, still) {
        const {img,id} = part;
        if (id === 'blade') {
            // PSD 绝对 x=175 为剑脊，只取护手以下、冰线以上的窄带。
            const left = 128, top = 258, w = 60, h = Math.floor(img.naturalHeight*2/3)-top;
            if (!bladeMask) {
                bladeMask = document.createElement('canvas'); bladeMask.width=w; bladeMask.height=h;
                const m=bladeMask.getContext('2d'); m.drawImage(img,left,top,w,h,0,0,w,h);
                m.globalCompositeOperation='source-in';
                const ridge=m.createLinearGradient(0,0,w,0);
                for(const [p,c] of [[0,'#ff154400'],[.30,'#ff154433'],[.50,'#ff466cff'],[.70,'#ff154433'],[1,'#ff154400']]) ridge.addColorStop(p,c);
                m.fillStyle=ridge; m.fillRect(0,0,w,h);
                const fade=m.createLinearGradient(0,0,0,h);
                for(const [p,c] of [[0,'transparent'],[.06,'white'],[.76,'white'],[1,'transparent']]) fade.addColorStop(p,c);
                m.globalCompositeOperation='destination-in'; m.fillStyle=fade; m.fillRect(0,0,w,h);
                bladeStrip=document.createElement('canvas'); bladeStrip.width=w; bladeStrip.height=h;
            }
            ctx.save(); ctx.globalAlpha*=.24; ctx.drawImage(bladeMask,x+left,y+top); ctx.restore();
            const u=(time%4.8)/2.8;
            if(still || u>=1) return;
            const m=bladeStrip.getContext('2d'), v=(1-u)*(h+220)-110;
            m.globalCompositeOperation='copy'; m.drawImage(bladeMask,0,0);
            const band=m.createLinearGradient(0,v-110,0,v+110);
            band.addColorStop(0,'transparent'); band.addColorStop(.55,'white'); band.addColorStop(1,'transparent');
            m.globalCompositeOperation='destination-in'; m.fillStyle=band; m.fillRect(0,0,w,h);
            ctx.drawImage(bladeStrip,x+left,y+top);
        } else if(id==='eye') {
            const cx=x+img.naturalWidth/2, cy=y+img.naturalHeight/2;
            ctx.save(); ctx.translate(cx,cy);
            const opacity=ctx.globalAlpha, breath=still ? .38 : .35+.25*Math.cos(time*TAU/5.5);
            // 保留红色而不把亮底滤成白；外晕与锐芯各有自己的衰减长度。
            ctx.globalCompositeOperation='source-over'; ctx.globalAlpha=opacity*breath;
            const ember=()=>[0,'#ff4559ef',.23,'#ff2444ba',.60,'#d6002526',.85,'#ba001b08',1,'#ba001b00'];
            drawGlow(ctx,'eye-ember-red',ember,0,0,19,21);
            const phase=(time+2.2)%11;
            if (!still && phase<1.8) {
                const rise=Math.min(1,phase/.27), tail=Math.max(0,(phase-.27)/1.53);
                const reach=rise*rise*(3-2*rise), power=reach*(1-tail)**1.7;
                const span=(8+158*reach)*(1-.32*tail);
                ctx.globalAlpha=opacity*power*.75;
                drawGlow(ctx,'eye-haze-red',ember,0,0,span*1.12,9);
                ctx.globalAlpha=opacity*power;
                const streak=()=>[0,'#ff716cf0',.09,'#ff4658e6',.4,'#ff2847c5',.72,'#ec183844',.90,'#d810300d',1,'#d2002100'];
                drawGlow(ctx,'eye-streak-red',streak,0,0,span,3.2);
                drawGlow(ctx,'eye-streak-red',streak,0,0,2.8,8+16*reach);
            }
            ctx.restore();
        }
    }

    global.MusicPrismSprites = Object.freeze({
        TAU,
        isLight,
        strokeTapered,
        tracePoly,
        drawDiamond,
        drawStarFlare,
        getPalette,
        buildLive2DSprites,
        texturesReady,
        heroImage, drawSwordLight,
        buildCelestialBackdropSvg,
        BURST_F,
        drawBurstCore,
        drawGlow,
        drawBurstWave,
        PRISM_COUNT: PRISM_SPECS.length
    });
})(window);
