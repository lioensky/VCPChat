(function (global) {
    'use strict';

    /*
     * 时计：画面左边是一组咬合的齿轮，主齿轮的轴心在左侧，歌词像钟表的指针一样从轴心向右伸出，
     * 一句一根，排成一把扇子。每唱到下一句，整组齿轮带着歌词扇面往上转一格，咔哒一下停住；
     * 秒针跟着播放时间走，擒纵轮每秒跳一格。低音来时轴承宝石亮一下。
     *
     * 画法：一个全屏三角形。齿轮是极坐标下的距离场（齿形、辐条、轴心、刷纹、斜面高光、落影都在着色器里算），
     * 歌词扇面是一张七行的字图，按像素所在的角度查是第几行、按半径查是行里的第几个字。
     * 字图只在换句时重画一次，下一句的字图在空闲时提前备好。
     */
    const Utils = global.MusicStageModeUtils;
    const Runtime = global.MusicStageRuntime;
    if (!Utils || !Runtime) throw new Error('MusicStageModeUtils and MusicStageRuntime must load before clockwork-manager.js');
    const { clamp, createElement } = Utils;
    const { resolveSupplementalText, buildGlyphTimeline, readableText } = Runtime;

    const FPS = Object.freeze({ 'energy-saving': 24, standard: 30, ultimate: 60 });
    const PIXELS = Object.freeze({ 'energy-saving': 0.9e6, standard: 1.6e6, ultimate: 3.0e6 });
    const RATIO = Object.freeze({ 'energy-saving': 1, standard: 1.5, ultimate: 2 });
    const ROWS = 7; // 当前句上下各三句
    const ROW_PX = 128;
    const ATLAS_W = 2048;
    const STEP = 0.2; // 相邻两句的夹角（弧度）
    const TURN = 0.7; // 换句时转一格用的秒数

    const hexRgb = (hex, fallback) => {
        const match = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
        if (!match) return fallback;
        const n = parseInt(match[1], 16);
        return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
    };
    const mixRgb = (a, b, k) => a.map((v, i) => v + (b[i] - v) * k);

    /* ───────────────────────── 时间 ───────────────────────── */

    const sungLines = lines => (lines || []).filter(line => readableText(line.fullText));
    // 此刻是第几句（-1 表示还没开唱）
    const lineIndexAt = (sung, t) => {
        let low = 0, high = sung.length - 1, result = -1;
        while (low <= high) {
            const mid = (low + high) >> 1;
            if (t >= sung[mid].startTime) { result = mid; low = mid + 1; } else high = mid - 1;
        }
        return result;
    };
    // 换句时的转动：略过头一点再回来，像齿轮咬住
    const settle = (x) => {
        if (x >= 1) return 1;
        if (x <= 0) return 0;
        const c = 1.9;
        const y = x - 1;
        return 1 + (c + 1) * y * y * y + c * y * y;
    };
    // 连续的「转到第几句」：整数部分是当前句，换句后 TURN 秒内从上一句转过来
    const smooth01 = (x) => { const k = clamp(x, 0, 1); return k * k * (3 - 2 * k); };
    const wheelAt = (sung, t) => {
        const index = lineIndexAt(sung, t);
        if (index < 0) return { index, turned: -1 };
        const since = t - sung[index].startTime;
        return { index, turned: index - 1 + settle(since / TURN) };
    };
    // 擒纵：每秒跳一格，跳的那一下用 0.12 秒
    const escapement = t => Math.floor(t) + settle(clamp((t - Math.floor(t)) / 0.12, 0, 1));

    /* ───────────────────────── GL ───────────────────────── */

    const VERT = `#version 300 es
void main() {
    vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
    gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;
    const FRAG = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D uText;
uniform sampler2D uGlyph;
uniform vec2 uRes;
uniform float uTime;
uniform float uTurn;      // 歌词扇面相对字图的转角
uniform float uGear;      // 主齿轮转角
uniform float uSecond;    // 秒针转角
uniform float uParallax;  // 分层视差强度：齿轮浮在表盘上方，倾斜时近的层错开得多
uniform float uFont;      // 字高（屏幕高的比例）
uniform float uGlow;      // 低音
uniform float uLight;     // 浅色主题
uniform float uWaiting;
uniform float uSecondHand;
uniform vec3 uField;
uniform vec3 uInk;
uniform vec3 uAccent;
uniform vec3 uBrass;
uniform vec3 uSteel;
uniform float uGrain;
uniform float uGrainStep;
uniform float uBeat;      // 鼓点（0..1，衰减）
uniform float uSmoke;     // 背景烟纹
uniform float uWire;      // 蓝图线稿层
uniform vec2 uShake;
uniform float uDrift;     // 视差：转过的句数
uniform vec2 uTilt;       // 表盘透视：绕竖轴、横轴的倾角
uniform sampler2D uSmokeTex;
uniform float uGap;      // 当前句下面让出来给翻译的角度
uniform float uMotion;   // 动态开关（减少动态效果时为 0）
out vec4 outColor;

const float PI = 3.14159265;
const float STEP = ${STEP.toFixed(4)};
const float R0 = 0.42;        // 歌词从这个半径开始
const float ROWS = ${ROWS}.0;

float hash12(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}

${Utils.NOISE_GLSL}
float fbm(vec2 p) {
    float v = 0.0, a = 0.5;
    for (int i = 0; i < 4; i++) { v += vnoise(p) * a; p = p * 2.03 + 7.1; a *= 0.5; }
    return v;
}

// 表盘透视：把屏幕点反投影回倾斜的表盘平面（先绕竖轴，再绕横轴）
vec2 dialPoint(vec2 p, float aspect) {
    const float D = 1.6;
    vec2 sp = p - vec2(aspect * 0.5, 0.5);
    float cy = cos(uTilt.x), sy = sin(uTilt.x);
    float X = sp.x * D / (D * cy - sp.x * sy);
    float Y = sp.y * (D + X * sy) / D;
    float cx = cos(uTilt.y), sx = sin(uTilt.y);
    float Y2 = Y * D / (D * cx - Y * sx);
    float X2 = X * (D + Y2 * sx) / D;
    return vec2(X2, Y2) + vec2(aspect * 0.5, 0.5);
}

// 一个齿轮：返回 (覆盖, 斜面, 刷纹坐标)。teeth 齿数，spokes 辐条数，ang 转角
vec3 gear(vec2 q, float R, float teeth, float spokes, float ang, float aa) {
    float r = length(q);
    if (r > R + 0.03) return vec3(0.0);
    float a = atan(q.y, q.x) - ang;
    float f = fract(a * teeth / (2.0 * PI));
    float tooth = smoothstep(0.16, 0.3, f) * smoothstep(0.84, 0.7, f);
    float h = 0.0125;
    float outer = R + h * (tooth - 0.5);
    float d = r - outer;
    float cover = 1.0 - smoothstep(-aa, aa, d);
    // 轮缘以内挖空，留辐条和轴心
    float rim = R - h - R * 0.12;
    float hub = R * 0.2;
    float sa = fract(a * spokes / (2.0 * PI)) - 0.5;
    float spokeW = (R * 0.07) / max(r, 0.001) * spokes / (2.0 * PI);
    float spoke = 1.0 - smoothstep(spokeW - aa / max(r, 0.01), spokeW + aa / max(r, 0.01), abs(sa));
    float armEdge = abs(abs(sa) - spokeW) * r * 2.0 * PI / spokes;
    if (teeth == 72.0 || teeth == 37.0) {
        // 根部是一根厚梁，过半径中点后分叉，在轮缘下形成柳叶形透孔。
        float x = clamp((r - hub) / (rim - hub), 0.0, 1.0);
        float branch = R * 0.145 * smoothstep(0.15, 0.92, x);
        float arc = sa * r * 2.0 * PI / spokes + R * 0.055 * sin(PI * x);
        float sd = abs(abs(arc) - branch) - R * mix(0.064, 0.029, smoothstep(0.2, 0.85, x));
        spoke = 1.0 - smoothstep(-aa, aa, sd);
        armEdge = abs(sd);
    }
    float window = smoothstep(hub, hub + aa, r) * (1.0 - smoothstep(rim - aa, rim, r));
    cover *= 1.0 - window * (1.0 - spoke);
    // 斜面：贴近边缘的地方亮或暗
    float edge = min(min(-d, abs(r - rim)), abs(r - hub));
    // 辐条两侧到边的弧长（只在轮缘和轴心之间）
    if (window > 0.0) edge = min(edge, armEdge);
    float bevel = 1.0 - smoothstep(0.0, 0.009, edge);
    return vec3(cover, bevel, r);
}

// 摄影棚：金属看起来是什么样，几乎全看它反射出什么。暗的房间（上面略亮）、左上一面大柔光箱、
// 右边一根竖的细灯条、地上一点暖的反光。r 是反射方向（z 朝着看的人）。
float studio(vec3 r) {
    // 浅色主题是一间亮的房间：暗处也不黑
    float room = mix(0.07, 0.3, uLight) + mix(0.07, 0.12, uLight) * smoothstep(-0.6, 0.9, r.y);
    float box = smoothstep(0.6, 0.93, dot(r, vec3(-0.5, 0.55, 0.67)));
    float strip = exp(-((r.x - 0.58) * (r.x - 0.58)) / 0.004) * smoothstep(-0.5, 0.3, r.y) * step(0.0, r.z);
    float floorWarm = smoothstep(0.1, -0.7, r.y) * 0.05;
    return room + box * 1.9 + strip * 0.85 + floorWarm;
}

// 金属：F0 是金属自己的颜色（黄铜偏金、钢偏冷灰），n 是法线，sp 是屏幕上离画面中心多远（看的方向跟着变）。
// 车削纹（径向的细沟）让反射沿切向抹开：顺着切向取三下平均，高光就成了一道道放射的亮带，齿轮转起来亮带不跟着转。
vec3 shadeMetal(vec3 F0, vec3 n, vec2 radial, vec2 sp, float spread) {
    vec3 V = normalize(vec3(-sp * 0.5, 1.0));
    vec3 Rf = reflect(-V, n);
    vec3 t = vec3(-radial.y, radial.x, 0.0);
    float e = (studio(normalize(Rf - t * spread)) + studio(Rf) + studio(normalize(Rf + t * spread))) / 3.0;
    float fres = pow(1.0 - max(dot(n, V), 0.0), 5.0);
    return (F0 + (1.0 - F0) * fres) * e;
}

// 同上，但不抹开（抛光的小件：宝石金套、秒针），只取一下
vec3 shadePolished(vec3 F0, vec3 n, vec2 sp) {
    vec3 V = normalize(vec3(-sp * 0.5, 1.0));
    float fres = pow(1.0 - max(dot(n, V), 0.0), 5.0);
    return (F0 + (1.0 - F0) * fres) * studio(reflect(-V, n));
}

// 齿轮是一块有厚度的金属板：顶面（略微拱起、车削纹、倒角）＋往右下露出来的一条侧壁。
// 倒角的法线由覆盖率的梯度算，只在倒角那一圈里差分。返回 (颜色, 覆盖)
vec4 gearLit(vec3 F0, vec2 q, float R, float teeth, float spokes, float ang, float aa, vec2 sp, float thick) {
    vec2 side = vec2(0.42, -0.9) * thick;
    vec3 g = gear(q, R, teeth, spokes, ang, aa);
    float wall = 0.0;
    if (g.x < 1.0) wall = gear(q + side, R, teeth, spokes, ang, aa).x * (1.0 - g.x);
    if (g.x <= 0.0 && wall <= 0.0) return vec4(0.0);
    const float W = 0.0055;      // 倒角宽
    const float E = 0.0025;
    float c0 = 1.0;
    vec2 grad = vec2(0.0);
    if (g.y > 0.0) c0 = gear(q, R, teeth, spokes, ang, W).x;
    if (c0 < 1.0) {
        grad = vec2(gear(q + vec2(E, 0.0), R, teeth, spokes, ang, W).x - c0,
                    gear(q + vec2(0.0, E), R, teeth, spokes, ang, W).x - c0) / E;
    }
    float r = max(g.z, 1e-4);
    vec2 radial = q / r;
    // 顶面微微拱起（中间高）：反射在面上慢慢挪，不是一块平的色
    vec3 n = normalize(vec3(-grad * 0.009 + radial * (r / R) * 0.16, 1.0));
    // 车削纹：一圈圈的细沟，每圈的深浅不一样；比一个像素还密的部分淡掉（不然会混叠成木纹）
    float fw = fwidth(r * 900.0);
    float rings = (hash12(vec2(floor(r * 900.0), 3.0)) - 0.5) * (1.0 - smoothstep(0.6, 1.6, fw));
    vec3 top = shadeMetal(F0, n, radial, sp, 0.28) * (1.0 + rings * 0.3);
    // 倒角上一道窄的高光（抛光的边比面亮）
    const vec3 BEVEL_L = vec3(-0.366813, 0.448327, 0.815139);
    const vec3 WALL_R = vec3(0.395092, -0.740797, 0.543251);
    float slope = smoothstep(0.02, 0.2, 1.0 - n.z);
    top += F0 * pow(max(dot(n, BEVEL_L), 0.0), 60.0) * slope * 1.4;
    // 侧壁：朝右下，反射的是暗的地面和房间，上沿贴着顶面的地方亮一线
    vec3 wallCol = F0 * (0.06 + 0.1 * studio(WALL_R));
    if ((teeth == 72.0 || teeth == 37.0) && r > R * 0.79) {
        float angle = atan(q.y, q.x) - ang;
        float groove = abs(r - (R - 0.0125 - R * 0.085));
        top *= 0.99 - 0.54 * (1.0 - smoothstep(0.0007, 0.0007 + aa, groove));
        float sector = fract(angle * spokes / (2.0 * PI)) - 0.5;
        vec2 pin = vec2(sector * r * 2.0 * PI / spokes, r - (R - 0.0125 - R * 0.05));
        float cap = R * 0.017;
        float dPin = length(pin);
        top = mix(top, uSteel * 0.16, 1.0 - smoothstep(cap, cap + aa, dPin));
        vec2 bevelPin = (pin.x * vec2(-radial.y, radial.x) + pin.y * radial) / cap;
        vec3 stud = shadePolished(uSteel, normalize(vec3(bevelPin, 1.0)), sp) + uSteel * 0.16;
        top = mix(top, stud, 1.0 - smoothstep(cap * 0.7 - aa, cap * 0.7 + aa, dPin));
    }
    vec3 c = mix(wallCol, top, g.x);
    return vec4(c, max(g.x, wall));
}

// 底板上的鱼鳞纹（一圈圈压出来的小圆，后压的盖住先压的），只在齿轮底下那块板上，很淡
float perlage(vec2 p) {
    vec2 g = p / 0.026;
    vec2 c = floor(g - 0.5);
    float v = 0.5, best = -1.0;
    for (int oy = 0; oy <= 1; oy++) for (int ox = 0; ox <= 1; ox++) {
        vec2 cc = c + vec2(float(ox), float(oy));
        vec2 ctr = cc + 0.5 + (vec2(hash12(cc), hash12(cc + 17.3)) - 0.5) * 0.3;
        float d = length(g - ctr);
        float order = hash12(cc + 5.1);
        // 每一圈是一块磨出来的圆斑：一侧亮一侧暗（磨痕是转着的），边上一道细暗线
        if (d < 0.85 && order > best) { best = order; v = 0.5 + 0.45 * dot((g - ctr) / max(d, 1e-3), vec2(-0.6, 0.8)) * smoothstep(0.0, 0.6, d) - smoothstep(0.76, 0.85, d) * 0.35; }
    }
    return v;
}

// 右下角镂空陀飞轮调速窗：鱼鳞纹沉孔 + 倒角秒圈 + 四轮/擒纵轮 + 砝码摆轮 + 烤蓝宝玑游丝 + 三臂飞笼 + 日内瓦纹横跨夹板与红宝石套筒
vec3 drawTourbillon(vec3 col, vec2 p, vec2 bc, vec2 lift, vec2 sp, float aa) {
    vec2 q0 = p - bc;
    float r0 = length(q0);
    const float R_OUT = 0.126;
    const float R_WELL = 0.105;
    if (r0 > R_OUT + 0.022) return col;

    float mtn = uMotion;
    // 24 秒一圈的陀飞轮飞笼 + 5Hz 擒纵步进脉冲 + 2.5Hz (18000 vph) 摆轮简谐摆动
    float step5 = floor(uTime * 5.0) + smoothstep(0.0, 0.16, fract(uTime * 5.0));
    float cageA = mtn > 0.5 ? (-uTime * (2.0 * PI / 24.0) - 0.0035 * sin(step5 * PI)) : -0.38;
    float sSwing = mtn > 0.5 ? sin(uTime * 2.0 * PI * 2.5) : 0.35;
    float swing = 2.05 * sSwing;

    // 1. 机芯沉孔底板：压暗 + 细密镀铑鱼鳞纹 + 左上内壁落影
    float inWell = 1.0 - smoothstep(R_WELL - aa, R_WELL + aa, r0);
    if (inWell > 0.0) {
        vec3 wellBase = mix(uField * 0.42, uField * 0.84, uLight);
        float perl = perlage(q0 * 1.55 + vec2(3.7, -1.9));
        wellBase += mix(uSteel, uInk, 0.35) * (perl - 0.45) * mix(0.11, 0.06, uLight);
        // 沉孔侧壁阴影（左上深、右下微反光）
        float wallSh = 1.0 - (1.0 - smoothstep(R_WELL - aa * 2.0, R_WELL, length(q0 - vec2(0.008, -0.011)))) * mix(0.58, 0.24, uLight);
        float rimGlow = smoothstep(R_WELL - 0.018, R_WELL, r0) * max(0.0, dot(q0 / max(r0, 1e-4), vec2(0.55, -0.83))) * 0.12;
        col = mix(col, wellBase * wallSh + uSteel * rimGlow, inWell);

        // 底层固定四轮（深灰钢色）与偏心步进擒纵轮（黄铜棘齿）
        vec2 qFourth = q0 + lift * 0.01;
        vec4 gFourth = gearLit(uSteel * 0.62, qFourth, 0.056, 40.0, 5.0, 0.25, aa, sp, 0.0028);
        col = mix(col, gFourth.rgb * 0.78, gFourth.a * inWell);

        float cc = cos(cageA), sc = sin(cageA);
        vec2 escOff = vec2(cc * 0.036 - sc * (-0.018), sc * 0.036 + cc * (-0.018));
        vec2 qEsc = q0 + lift * 0.018 - escOff;
        float escAng = cageA * 2.4 + step5 * (2.0 * PI / 15.0);
        float escSh = gear(q0 - escOff - vec2(0.004, -0.006), 0.032, 15.0, 3.0, escAng, aa * 3.0).x;
        col *= 1.0 - escSh * inWell * mix(0.35, 0.14, uLight);
        vec4 gEsc = gearLit(uBrass * vec3(1.04, 0.9, 0.68), qEsc, 0.032, 15.0, 3.0, escAng, aa, sp, 0.0026);
        col = mix(col, gEsc.rgb, gEsc.a * inWell);
        // 擒纵轮轴小红宝石
        float dEsc = length(qEsc);
        float escJewel = 1.0 - smoothstep(0.0045 - aa, 0.0045, dEsc);
        col = mix(col, vec3(0.78, 0.09, 0.16), escJewel * inWell);
    }

    // 2. 铍铜砝码摆轮（Glucydur Balance Wheel）：宽厚倒角轮缘 + 三根收腰辐条 + 12 颗微调金螺钉
    vec2 qBal = q0 + lift * 0.03;
    float rBal = length(qBal);
    const float R_BAL = 0.076;
    if (rBal < R_BAL + 0.014 && inWell > 0.0) {
        float baseA = atan(qBal.y, qBal.x);
        float aBal = baseA - cageA - swing;
        // 摆轮落影
        vec2 qs = q0 - vec2(0.0055, -0.0075);
        float rs = length(qs);
        float shRing = 1.0 - smoothstep(0.0055, 0.0055 + aa * 4.0, abs(rs - R_BAL));
        col *= 1.0 - shRing * inWell * mix(0.38, 0.15, uLight);

        float rimHalf = 0.0048;
        float dRim = abs(rBal - R_BAL) - rimHalf;
        float rimCov = 1.0 - smoothstep(-aa, aa, dRim);
        // 三根收腰辐条
        float sa = (fract(aBal * 3.0 / (2.0 * PI) + 0.5) - 0.5) * (2.0 * PI / 3.0) * rBal;
        float spokeHalf = mix(0.0034, 0.0019, clamp(rBal / R_BAL, 0.0, 1.0));
        float spokeCov = (1.0 - smoothstep(spokeHalf - aa, spokeHalf + aa, abs(sa))) * step(0.013, rBal) * step(rBal, R_BAL - rimHalf * 0.4);
        // 外沿 12 颗配重金螺钉
        float scrArc = (fract(aBal * 12.0 / (2.0 * PI) + 0.5) - 0.5) * (2.0 * PI / 12.0) * (R_BAL + 0.005);
        float dScr = length(vec2(scrArc, rBal - (R_BAL + 0.0052))) - 0.0026;
        float scrCov = (1.0 - smoothstep(-aa, aa, dScr)) * step(R_BAL, rBal);

        float balCov = clamp(max(rimCov, max(spokeCov, scrCov)), 0.0, 1.0);
        if (balCov > 0.0) {
            vec2 rq = qBal / max(rBal, 1e-4);
            float crown = clamp((rBal - R_BAL) / max(rimHalf, 1e-4), -1.0, 1.0);
            vec3 nBal = normalize(vec3(rq * crown * 0.52 * rimCov + vec2(-rq.y, rq.x) * clamp(sa / max(spokeHalf, 1e-4), -1.0, 1.0) * 0.35 * spokeCov, 1.0));
            vec3 goldF0 = mix(uBrass, vec3(0.98, 0.82, 0.46), 0.45);
            vec3 balCol = shadeMetal(goldF0, nBal, rq, sp, 0.22);
            // 倒角亮线
            float edgeHi = (1.0 - smoothstep(0.0, aa * 2.2, abs(dRim))) * 0.55;
            balCol += goldF0 * edgeHi;
            col = mix(col, balCol, balCov * inWell);
        }
    }

    // 3. 烤蓝宝玑游丝（Blued-Steel Breguet Hairspring）：8 圈同心呼吸金属丝 + 宝玑上绕外桩曲线
    vec2 qSpr = q0 + lift * 0.038;
    float rSpr = length(qSpr);
    if (rSpr > 0.009 && rSpr < 0.058 && inWell > 0.0) {
        float angS = atan(qSpr.y, qSpr.x) - cageA;
        float breath = 1.0 + 0.075 * sSwing;
        float pitch = 0.0051 * breath;
        float rStart = 0.0115;
        float phi = angS - swing * 0.52;
        float turnK = clamp(floor((rSpr - rStart - pitch * (phi + PI) / (2.0 * PI)) / pitch + 0.5), 0.0, 7.0);
        float sr = rStart + pitch * ((phi + PI) / (2.0 * PI) + turnK);
        float wireHalf = 0.00075;
        float dWire = abs(rSpr - sr);
        float coilMask = (1.0 - smoothstep(wireHalf, wireHalf + aa, dWire)) * step(0.011, rSpr) * step(rSpr, 0.0525);

        // 宝玑上绕末端曲线（从最外圈折向飞笼游丝外桩）
        float overA = mod(angS + 0.9, 2.0 * PI) - PI;
        float overR = mix(0.051 * breath, 0.056, smoothstep(-0.9, 0.9, overA));
        float overMask = (1.0 - smoothstep(0.00095, 0.00095 + aa, abs(rSpr - overR))) * smoothstep(-1.05, -0.75, overA) * (1.0 - smoothstep(0.75, 1.05, overA));

        float sprMask = max(coilMask, overMask * 0.95);
        if (sprMask > 0.0) {
            vec2 rq = qSpr / max(rSpr, 1e-4);
            float cyl = clamp((rSpr - sr) / max(wireHalf + aa, 1e-4), -1.0, 1.0);
            vec3 nSpr = normalize(vec3(rq * cyl * 0.78, 1.0));
            vec3 bluedF0 = mix(vec3(0.16, 0.42, 0.88), uAccent, 0.14 * uBeat);
            vec3 sprCol = shadePolished(bluedF0, nSpr, sp) * 1.35 + bluedF0 * 0.22;
            col = mix(col, sprCol, sprMask * inWell * 0.94);
        }
    }

    // 4. 三臂镂空陀飞轮飞笼（Openworked Tourbillon Carriage）：随秒旋转 + 45° 镜面抛光倒角（Anglage）
    vec2 qCage = q0 + lift * 0.046;
    float rCage = length(qCage);
    if (rCage < 0.096 && inWell > 0.0) {
        float aC = atan(qCage.y, qCage.x) - cageA;
        // 外圈纤细联结环（带三处内凹弧形镂空）
        float lobe = cos(aC * 3.0);
        float rRing = 0.0885 - 0.0032 * smoothstep(-0.2, 0.9, lobe);
        float dOuter = abs(rCage - rRing) - 0.0024;
        // 三根曲线飞笼臂（带些微涡旋弧度与中段收腰）
        float armTwist = aC - 0.16 * sin((rCage - 0.016) * 26.0);
        float armArc = (fract(armTwist * 3.0 / (2.0 * PI) + 0.5) - 0.5) * (2.0 * PI / 3.0) * max(rCage, 0.012);
        float armHalf = mix(0.0042, 0.0021, sin(clamp((rCage - 0.015) / 0.072, 0.0, 1.0) * PI));
        float dArm = max(abs(armArc) - armHalf, max(0.015 - rCage, rCage - rRing));
        // 中央轮毂环
        float dHub = abs(rCage - 0.0155) - 0.0026;
        // 一根飞笼臂尖端的蓝钢小秒针指标
        float secArc = mod(aC + PI, 2.0 * PI) - PI;
        float dPtr = max(abs(secArc * rCage) - mix(0.0022, 0.0005, clamp((rCage - 0.086) / 0.015, 0.0, 1.0)), max(0.086 - rCage, rCage - 0.101));

        float dCage = min(min(dOuter, dArm), min(dHub, dPtr));
        // 飞笼对下层摆轮的落影
        vec2 qcs = qCage - vec2(0.004, -0.0055);
        float rcs = length(qcs);
        float acs = atan(qcs.y, qcs.x) - cageA;
        float shArm = (1.0 - smoothstep(0.003, 0.003 + aa * 3.5, abs((fract(acs * 3.0 / (2.0 * PI) + 0.5) - 0.5) * (2.0 * PI / 3.0) * max(rcs, 0.012)))) * step(0.015, rcs) * step(rcs, 0.091);
        col *= 1.0 - shArm * inWell * mix(0.32, 0.12, uLight);

        float cageCov = 1.0 - smoothstep(-aa, aa, dCage);
        if (cageCov > 0.0) {
            vec2 rq = qCage / max(rCage, 1e-4);
            float bev = 1.0 - smoothstep(0.0, 0.0018 + aa, abs(dCage));
            vec3 nCage = normalize(vec3(-rq.y * bev * 0.45, rq.x * bev * 0.45, 1.0));
            bool isPtr = dPtr <= dCage + 1e-4 && rCage > 0.088;
            vec3 f0 = isPtr ? mix(vec3(0.18, 0.46, 0.92), uAccent, 0.5) : mix(uSteel, vec3(0.82, 0.84, 0.88), 0.35);
            vec3 cCol = shadeMetal(f0, nCage, rq, sp, 0.16);
            // Anglage 45° 镜面亮边
            cCol += vec3(0.95, 0.96, 1.0) * bev * mix(0.42, 0.25, uLight);
            col = mix(col, cCol, cageCov * inWell);
        }
    }

    // 5. 外圈立体倒角表圈（Beveled Chapter Ring）+ 60 格精密秒刻度 + 3 颗烤蓝固机螺钉
    {
        float dBez = max(R_WELL - r0, r0 - R_OUT);
        // 表圈外沿落影
        float outSh = (1.0 - smoothstep(R_OUT, R_OUT + aa * 6.0, length(q0 - vec2(0.006, -0.008)))) * step(R_OUT, r0);
        col *= 1.0 - outSh * mix(0.42, 0.16, uLight);

        float bezCov = 1.0 - smoothstep(-aa, aa, dBez);
        if (bezCov > 0.0) {
            vec2 rq = q0 / max(r0, 1e-4);
            float mid = (R_WELL + R_OUT) * 0.5;
            float halfW = (R_OUT - R_WELL) * 0.5;
            float slope = (r0 - mid) / halfW; // 内倾到外倾双倒角面
            vec3 nBez = normalize(vec3(rq * slope * 0.62, 1.0));
            vec3 bezF0 = mix(uSteel, uBrass, 0.28);
            vec3 bezCol = shadeMetal(bezF0, nBez, rq, sp, 0.26);
            // 内口抛光金边线
            float innerLip = 1.0 - smoothstep(0.0, 0.0022 + aa, abs(r0 - R_WELL - 0.0014));
            bezCol = mix(bezCol, shadePolished(uBrass, normalize(vec3(-rq * 0.55, 1.0)), sp) * 1.15, innerLip * 0.85);

            // 60 格秒刻度（每 5 秒加粗并用强调/黄铜色）
            float a0 = atan(q0.y, q0.x);
            float tickDist = abs(fract(a0 * 60.0 / (2.0 * PI) + 0.5) - 0.5) * (2.0 * PI * r0 / 60.0);
            float isFive = step(abs(fract(a0 * 12.0 / (2.0 * PI) + 0.5) - 0.5), 0.025);
            float tHalf = mix(0.00055, 0.00115, isFive);
            float tLen = mix(R_WELL + 0.0075, R_WELL + 0.0125, isFive);
            float tickCov = (1.0 - smoothstep(tHalf, tHalf + aa, tickDist)) * step(R_WELL + 0.0025, r0) * (1.0 - smoothstep(tLen, tLen + aa, r0));
            vec3 tickInk = mix(mix(uField * 0.3, uInk * 0.65, 0.5), mix(uBrass, uAccent, 0.45), isFive);
            bezCol = mix(bezCol, tickInk, tickCov * 0.88);

            // 3 颗外圈烤蓝开槽螺钉（120° 均布，避开横跨夹板两端）
            for (int si = 0; si < 3; si++) {
                float sa = 0.72 + float(si) * (2.0 * PI / 3.0);
                vec2 scPos = vec2(cos(sa), sin(sa)) * ((R_WELL + R_OUT) * 0.52);
                vec2 ds = q0 - scPos;
                float dScrew = length(ds) - 0.0042;
                float scCov = 1.0 - smoothstep(-aa, aa, dScrew);
                if (scCov > 0.0) {
                    vec3 nSc = normalize(vec3(ds / 0.0042 * 0.65, 1.0));
                    vec3 scCol = shadePolished(vec3(0.16, 0.38, 0.78), nSc, sp) * 1.2;
                    float slot = 1.0 - smoothstep(0.00065, 0.00065 + aa, abs(ds.x * sin(sa * 1.7) - ds.y * cos(sa * 1.7)));
                    scCol *= 1.0 - slot * 0.72;
                    bezCol = mix(bezCol, scCol, scCov);
                }
            }
            col = mix(col, bezCol, bezCov);
        }
    }

    // 6. 最上层：一字燕尾镂空陀飞轮夹板（Côtes de Genève 日内瓦纹 + 镜面倒角 + 黄金套筒红宝石避震器）
    {
        vec2 qBr = q0 + lift * 0.06;
        const float BA = -0.24; // 约 -14° 倾角，呼应扇面动势
        float cb = cos(BA), sb = sin(BA);
        vec2 b = vec2(cb * qBr.x + sb * qBr.y, -sb * qBr.x + cb * qBr.y);
        vec2 bSh = vec2(cb * (q0.x - 0.006) + sb * (q0.y + 0.0085), -sb * (q0.x - 0.006) + cb * (q0.y + 0.0085));

        // 夹板轮廓：两端固定耳圆座 + 收腰燕尾横梁 + 中央宝石轴承环
        float spanX = clamp(b.x, -0.114, 0.114);
        float waist = mix(0.0046, 0.0088, pow(abs(spanX) / 0.114, 1.6));
        float dBar = length(vec2(b.x - spanX, b.y)) - waist;
        float dLugL = length(b - vec2(-0.114, 0.0)) - 0.0105;
        float dLugR = length(b - vec2(0.114, 0.0)) - 0.0105;
        float dEye = length(b) - 0.0235;
        // 横梁两侧镂空槽，让底下的蓝钢游丝漏出来
        float slotX = clamp(abs(b.x), 0.034, 0.088);
        float dCut = length(vec2(abs(b.x) - slotX, b.y)) - 0.0021;
        float dBridge = max(min(min(dBar, dEye), min(dLugL, dLugR)), -dCut);

        // 夹板在沉孔内的柔和落影
        float spanSh = clamp(bSh.x, -0.114, 0.114);
        float waistSh = mix(0.0046, 0.0088, pow(abs(spanSh) / 0.114, 1.6));
        float dBrSh = min(length(vec2(bSh.x - spanSh, bSh.y)) - waistSh, length(bSh) - 0.0235);
        float brSh = 1.0 - smoothstep(-aa, aa * 5.0, dBrSh);
        col *= 1.0 - brSh * mix(0.42, 0.16, uLight);

        float brCov = 1.0 - smoothstep(-aa, aa, dBridge);
        if (brCov > 0.0) {
            float bev = 1.0 - smoothstep(0.0, 0.0022 + aa, abs(dBridge));
            // 日内瓦条纹（Côtes de Genève）：沿夹板横向周期性丝光法线微偏
            float stripePhase = fract(b.y * 58.0);
            float cotes = sin(stripePhase * 2.0 * PI) * 0.09 * (1.0 - bev);
            vec2 gradDir = normalize(b + vec2(1e-5));
            vec3 nBr = normalize(vec3(gradDir.x * bev * 0.42, gradDir.y * bev * 0.42 + cotes, 1.0));
            vec3 brF0 = mix(uSteel, vec3(0.84, 0.85, 0.88), 0.32);
            vec3 brCol = shadeMetal(brF0, nBr, vec2(cb, sb), sp, 0.24) * (1.0 + 0.08 * cos((stripePhase - 0.5) * PI));
            // 镜面抛光倒角高光
            brCol += vec3(0.98, 0.97, 0.95) * bev * mix(0.48, 0.28, uLight);

            // 左右耳座两颗抛光固机螺钉
            for (int li = -1; li <= 1; li += 2) {
                vec2 dL = b - vec2(float(li) * 0.114, 0.0);
                float dLS = length(dL) - 0.0052;
                float lsCov = 1.0 - smoothstep(-aa, aa, dLS);
                if (lsCov > 0.0) {
                    vec3 nLS = normalize(vec3(dL / 0.0052 * 0.7, 1.0));
                    vec3 lsCol = shadePolished(uSteel * 1.12, nLS, sp);
                    float lSlot = 1.0 - smoothstep(0.00075, 0.00075 + aa, abs(dL.x * 0.5 + dL.y * 0.866));
                    lsCol *= 1.0 - lSlot * 0.7;
                    brCol = mix(brCol, lsCol, lsCov);
                }
            }
            col = mix(col, brCol, brCov);
        }

        // 中央黄金套筒（Gold Chaton）+ 马蹄形避震簧 + 通透弧面红宝石轴承
        float dCenter = length(qBr);
        const float RR = 0.0115;
        const float RC = 0.0185;
        if (dCenter < RC + aa * 2.0) {
            vec2 dir = qBr / max(dCenter, 1e-5);
            float chaton = (1.0 - smoothstep(RC - aa, RC, dCenter)) * smoothstep(RR - aa, RR, dCenter);
            float u = (dCenter - (RR + RC) * 0.5) / ((RC - RR) * 0.5);
            vec3 nc = normalize(vec3(dir * u * 0.9, 1.0));
            vec3 gold = shadePolished(uBrass * vec3(1.04, 0.95, 0.78), nc, sp);
            // 避震器三瓣花簧刻槽（Incabloc lyre spring）
            float lyre = step(0.62, cos((atan(b.y, b.x) * 3.0))) * smoothstep(RR + 0.001, RC - 0.001, dCenter);
            gold = mix(gold, gold * 0.58, lyre * 0.45);
            gold *= 1.0 - (1.0 - smoothstep(0.0, aa * 2.0, dCenter - RR)) * 0.55;
            col = mix(col, gold, chaton);

            vec2 dq = qBr / RR;
            float body = 1.0 - smoothstep(RR - aa, RR, dCenter);
            if (body > 0.0) {
                float z = sqrt(max(0.0, 1.0 - dot(dq, dq)));
                vec3 nj = normalize(vec3(dq * 0.75, z + 0.35));
                vec3 V = normalize(vec3(-sp * 0.5, 1.0));
                float fres = 0.05 + 0.95 * pow(1.0 - max(dot(nj, V), 0.0), 5.0);
                float glow = smoothstep(-0.3, 0.9, dot(dq, vec2(0.55, -0.6)));
                vec3 ruby = vec3(0.58, 0.03, 0.08) * (0.24 + 1.15 * glow) + vec3(0.95, 0.14, 0.14) * glow * glow * 0.4;
                ruby *= 1.0 - smoothstep(0.7, 1.0, length(dq)) * 0.55;
                vec3 jc = mix(ruby, vec3(1.0, 0.92, 0.9) * studio(reflect(-V, nj)), fres);
                float hole = 1.0 - smoothstep(0.2 - aa / RR, 0.2, length(dq));
                jc = mix(jc, uSteel * (0.4 + 0.5 * smoothstep(0.2, -0.1, length(dq + vec2(0.06, -0.06)))), hole);
                col = mix(col, jc, body);
            }
            col += vec3(1.0, 0.24, 0.26) * (uGlow * 0.26 + uBeat * 0.22) * exp(-dCenter * dCenter / (RR * RR * 6.5));
        }
    }
    return col;
}

void main() {
    vec2 uv = gl_FragCoord.xy / uRes;
    float aspect = uRes.x / uRes.y;
    vec2 p = vec2(uv.x * aspect, uv.y);
    float aa = 1.5 / uRes.y;
    vec2 hubC = vec2(min(0.3, aspect * 0.16), 0.5) + uShake;
    // 表盘透视：把屏幕点反投影回倾斜的表盘平面（先绕竖轴，再绕横轴）
    {
        vec2 sp = p - vec2(aspect * 0.5, 0.5);
        p = dialPoint(p, aspect);
        aa *= 1.0 + abs(sp.x * sin(uTilt.x)) + abs(sp.y * sin(uTilt.y));
    }

    // 两个小齿轮都咬着主齿轮：左下一个，左上一个。转角按齿数比算，齿正好错开半个齿
    const float PHI2 = 4.0, PHI3 = 2.1;
    const vec2 DIR2 = vec2(-0.653644, -0.756802);
    const vec2 DIR3 = vec2(-0.504846, 0.863209);
    vec2 C2 = hubC + DIR2 * (0.33 + 0.17);
    vec2 C3 = hubC + DIR3 * (0.33 + 0.095);
    float A2 = PHI2 + PI + ((PHI2 - uGear) * 72.0 - PI) / 37.0;
    float A3 = PHI3 + PI + ((PHI3 - uGear) * 72.0 - PI) / 20.0;

    // 底：一点从左上来的光
    vec3 col = uField * (0.82 + 0.3 * smoothstep(1.4, 0.0, length(p - vec2(0.2, 0.95))));

    // 背景：慢慢流动的大理石烟纹，亮的地方叠一层细网点
    if (uSmoke > 0.0) {
        // 烟纹的场很平滑，在 1/4 边长的图上先算好（smokeFrag），这里双线性取样
        float m = texture(uSmokeTex, uv).r;
        float vein = smoothstep(0.42, 0.75, m) * (0.6 + 0.4 * smoothstep(0.3, 1.2, p.x));
        vec3 tone = mix(uInk, uSteel, 0.4);
        // 雾里一道宽而缓的斜光掠过底板，横向歌词带保留暗场。
        float sweep = p.x * 2.9 - p.y * 2.1 + m * 1.6 - uTime * uMotion * 0.19;
        float silk = smoothstep(0.32, 0.98, cos(sweep));
        float margin = smoothstep(0.045, 0.29, abs(p.y - 0.5));
        col += (tone * vein * mix(0.09, 0.05, uLight) + mix(uSteel, uBrass, 0.48) * silk * (0.024 + 0.085 * margin) * (0.4 + vein)) * uSmoke;
        float ca = 0.7071;
        vec2 g = vec2(gl_FragCoord.x * ca + gl_FragCoord.y * ca, -gl_FragCoord.x * ca + gl_FragCoord.y * ca) / 4.0;
        float dots = 1.0 - smoothstep(0.18, 0.32, length(fract(g) - 0.5) / max(vein, 0.05) * 0.4);
        col = mix(col, tone * mix(0.32, 0.6, uLight), dots * vein * 0.18 * uSmoke);
    }

    // 蓝图线稿：主齿轮后面一层细线画的齿轮组和作图圆，转动时比主齿轮慢一拍（视差）
    if (uWire > 0.0) {
        float train = uTime * uMotion * 0.045;
        vec2 off = vec2(0.0, -0.025 * sin(uDrift * 0.12));
        vec3 lineCol = mix(uInk, uSteel, 0.5);
        float wl = 0.0;
        int nWire = uRes.x > 0.0 ? 5 : 0;
        for (int i = 0; i < nWire; i++) {
            float fi = float(i);
            vec2 c = hubC + off + vec2(0.62 + fi * 0.31 + sin(fi * 3.1) * 0.08, sin(fi * 2.3) * 0.36);
            if (i == 4) c = hubC + off + vec2(-0.05, 0.0);
            float R = i == 4 ? 0.46 : 0.07 + fract(fi * 0.618) * 0.09;
            vec2 dc = p - c;
            float r = length(dc);
            if (r > R * 1.2 + 0.02) continue;
            float teeth = i == 4 ? 96.0 : floor(R * 220.0);
            float ang = (uGear + train) * (i == 4 ? -0.75 : (mod(fi, 2.0) < 1.0 ? 1.0 : -1.0) * 72.0 / teeth * 0.3);
            vec3 gw = gear(dc, R, teeth, i == 4 ? 7.0 : 3.0 + mod(fi, 3.0), ang, aa * 1.2);
            wl = max(wl, gw.x * (1.0 - gw.x) * 4.0);
            wl = max(wl, (1.0 - smoothstep(0.0, aa * 1.2, abs(r - R * 0.55))) * 0.6);
        }
        // 作图线：过主轴的几条放射线和同心圆
        vec2 q = p - hubC - off;
        float r = length(q), a = atan(q.y, q.x);
        float rad = (1.0 - smoothstep(0.0, aa * 1.2, abs(fract(a * 8.0 / (2.0 * PI) + 0.5) - 0.5) * 2.0 * PI * r / 8.0)) * step(0.4, r) * step(r, 0.62);
        float circ = (1.0 - smoothstep(0.0, aa * 1.2, abs(r - 0.52))) + (1.0 - smoothstep(0.0, aa * 1.2, abs(r - 0.6))) * 0.6;
        wl = max(wl, max(rad * 0.5, circ * 0.7));
        col = mix(col, lineCol, wl * mix(0.16, 0.22, uLight) * uWire * (1.0 + uBeat * 0.6));
    }

    // 底板：齿轮组底下那块板压着鱼鳞纹（从轴心往外淡掉）
    {
        float r = length(p - hubC);
        float plate = 1.0 - smoothstep(0.3, 0.36, r);
        if (plate > 0.0) col += mix(uSteel, uInk, 0.5) * (perlage(p - hubC) - 0.4) * 0.07 * plate * (1.0 - uLight * 0.5);
    }

    // 刻度环：固定不转，60 格，指针位置（三点钟）那格是强调色
    {
        vec2 q = p - hubC;
        float r = length(q);
        float ringIn = 0.355, ringOut = 0.385;
        if (r >= ringIn - aa && r <= ringOut + aa + 0.002) {
            float a = atan(q.y, q.x);
            float inRing = smoothstep(ringIn - aa, ringIn, r) * (1.0 - smoothstep(ringOut, ringOut + aa, r));
            float tick = abs(fract(a * 60.0 / (2.0 * PI) + 0.5) - 0.5) * 2.0 * PI * r / 60.0;
            float major = step(abs(fract(a * 12.0 / (2.0 * PI) + 0.5) - 0.5), 0.02);
            float tw = mix(0.0012, 0.0024, major);
            float len = mix(0.37, 0.358, major);
            float mark = (1.0 - smoothstep(tw, tw + aa, tick)) * smoothstep(len - aa, len, r) * inRing;
            float line = (1.0 - smoothstep(0.0012, 0.0012 + aa, abs(r - ringOut + 0.002)));
            float here = 1.0 - smoothstep(0.03, 0.05, abs(a));
            vec3 ink = mix(uInk, uAccent, here);
            col = mix(col, ink, (mark + line * 0.8) * min(1.0, 0.55 + uBeat * 0.45));
        }
        // 鼓点：刻度一圈亮起来，再从轴心推出一道冲击波
        if (uBeat > 0.001) {
            float wave = 0.39 + (1.0 - uBeat) * 0.55;
            float shock = exp(-pow((r - wave) / 0.006, 2.0)) * uBeat * uBeat;
            col += mix(uInk, uAccent, 0.4) * shock * 0.35;
        }
    }

    // 落影
    {
        vec2 s = vec2(0.012, -0.016);
        float shadow = 0.0;
        int nSh = uRes.x > 0.0 ? 3 : 0;
        for (int si = 0; si < nSh; si++) {
            vec2 gc = si == 0 ? hubC : (si == 1 ? C2 : C3);
            float gr = si == 0 ? 0.33 : (si == 1 ? 0.17 : 0.095);
            float gt = si == 0 ? 72.0 : (si == 1 ? 37.0 : 20.0);
            float gs = si == 0 ? 5.0 : (si == 1 ? 4.0 : 3.0);
            float ga = si == 0 ? uGear : (si == 1 ? A2 : A3);
            shadow = max(shadow, gear(p - gc - s, gr, gt, gs, ga, aa * 6.0).x);
        }
        col *= 1.0 - shadow * mix(0.45, 0.18, uLight);
    }

    // 擒纵轮（小、钢色）、副齿轮、主齿轮。主齿轮在最前
    vec2 c2 = C2, c3 = C3;
    float a2 = A2, a3 = A3;
    // 每层浮在表盘上方不同的高度：表盘一倾斜，层和层、层和落影就错开（主齿轮最高）
    vec2 lift = vec2(sin(uTilt.x), -sin(uTilt.y)) * uParallax;
    vec2 L1 = lift * 0.075, L2 = lift * 0.05, L3 = lift * 0.032;
    vec2 sp = p - vec2(aspect * 0.5, 0.5);
    int nG = uRes.x > 0.0 ? 3 : 0;
    for (int gi = 0; gi < nG; gi++) {
        vec3 gcol = gi == 0 ? uSteel : (gi == 1 ? uBrass * vec3(0.97, 0.95, 0.92) : uBrass);
        vec2 gq = gi == 0 ? (p + L3 - c3) : (gi == 1 ? (p + L2 - c2) : (p + L1 - hubC));
        float gr = gi == 0 ? 0.095 : (gi == 1 ? 0.17 : 0.33);
        float gt = gi == 0 ? 20.0 : (gi == 1 ? 37.0 : 72.0);
        float gs = gi == 0 ? 3.0 : (gi == 1 ? 4.0 : 5.0);
        float ga = gi == 0 ? a3 : (gi == 1 ? a2 : uGear);
        float gth = gi == 0 ? 0.004 : (gi == 1 ? 0.005 : 0.007);
        vec4 g = gearLit(gcol, gq, gr, gt, gs, ga, aa, sp, gth);
        col = mix(col, g.rgb, g.a);
    }

    // 轴心宝石：嵌在一圈抛光的金套（chaton）里的红宝石轴承，中间一个穿轴的小孔。
    // 宝石是一颗低的圆顶：左上来的光在顶上一点白的高光，光穿过去在右下那边透出来（里面亮），边上暗。低音时亮。
    int nJewel = uRes.x > 0.0 ? 3 : 0;
    for (int i = 0; i < nJewel; i++) {
        vec2 c = i == 0 ? hubC - L1 - lift * 0.012 : (i == 1 ? c2 - L2 : c3 - L3);
        float rr = i == 0 ? 0.026 : 0.015;
        vec2 dv = p - c;
        float d = length(dv);
        if (d > rr * 2.4) continue;
        vec2 dir = dv / max(d, 1e-5);
        // 金套：一圈拱起的抛光环，里沿压一道暗线
        float rc = rr * 1.6;
        float chaton = (1.0 - smoothstep(rc - aa, rc, d)) * smoothstep(rr - aa, rr, d);
        float u = (d - (rr + rc) * 0.5) / ((rc - rr) * 0.5);
        vec3 nc = normalize(vec3(dir * u * 0.9, 1.0));
        vec3 gold = shadePolished(uBrass, nc, sp);
        gold *= 1.0 - (1.0 - smoothstep(0.0, aa * 2.0, d - rr)) * 0.6;
        col = mix(col, gold, chaton);
        // 宝石
        vec2 dq = dv / rr;
        float body = 1.0 - smoothstep(rr - aa, rr, d);
        if (body > 0.0) {
            float z = sqrt(max(0.0, 1.0 - dot(dq, dq)));
            vec3 nj = normalize(vec3(dq * 0.75, z + 0.35));
            vec3 V = normalize(vec3(-sp * 0.5, 1.0));
            float fres = 0.05 + 0.95 * pow(1.0 - max(dot(nj, V), 0.0), 5.0);
            float glow = smoothstep(-0.3, 0.9, dot(dq, vec2(0.55, -0.6)));
            vec3 ruby = vec3(0.55, 0.03, 0.07) * (0.22 + 1.1 * glow) + vec3(0.9, 0.12, 0.12) * glow * glow * 0.35;
            ruby *= 1.0 - smoothstep(0.7, 1.0, length(dq)) * 0.55;
            vec3 jc = mix(ruby, vec3(1.0, 0.92, 0.9) * studio(reflect(-V, nj)), fres);
            // 穿轴的小孔：钢的轴尖从孔里露出来
            float hole = 1.0 - smoothstep(0.17 - aa / rr, 0.17, length(dq));
            jc = mix(jc, uSteel * (0.35 + 0.5 * smoothstep(0.17, -0.1, length(dq + vec2(0.06, -0.06)))), hole);
            col = mix(col, jc, body);
        }
        col += vec3(1.0, 0.25, 0.25) * uGlow * exp(-d * d / (rr * rr * 6.0)) * 0.3;
        if (i == 0 && uBeat > 0.01) {
            vec2 sq = dv / rr;
            float star = exp(-abs(sq.x) * 3.0) * exp(-abs(sq.y) * 0.18) + exp(-abs(sq.y) * 3.0) * exp(-abs(sq.x) * 0.18);
            col += vec3(1.0, 0.55, 0.5) * (star * 0.5 + exp(-dot(sq, sq) * 0.4) * 0.8) * uBeat;
        }
    }

    // 右下角镂空陀飞轮调速窗（窄竖屏时自动收起，避免与底栏挤占）
    if (aspect > 0.95) {
        vec2 bc = vec2(aspect - min(0.24, aspect * 0.155), 0.258);
        col = drawTourbillon(col, p, bc, lift, sp, aa);
    }

    // 秒针：从轴心伸到刻度环，跟播放时间走。一根细长的抛光针：根部粗、往针尖收细，尾巴上一个配重圆，
    // 中间一道棱（一侧亮一侧暗），底下压一道淡的落影
    if (uSecondHand > 0.5) {
        vec2 q = p + L1 + lift * 0.012 - hubC;   // 秒针装在宝石上面，跟着最高那层错开
        if (dot(q, q) < 0.18) {
            vec2 dir = vec2(cos(uSecond), sin(uSecond));
            vec2 shadowQ = q - vec2(0.006, -0.009);
            for (int pass = 0; pass < 2; pass++) {
                vec2 hq = pass == 0 ? shadowQ : q;
                float along = dot(hq, dir);
                float signed = dir.x * hq.y - dir.y * hq.x;
                float wHalf = mix(0.0034, 0.0009, clamp(along / 0.36, 0.0, 1.0));
                float hand = (1.0 - smoothstep(wHalf, wHalf + aa, abs(signed))) * step(-0.05, along) * step(along, 0.36);
                float tail = 1.0 - smoothstep(0.0075 - aa, 0.0075, length(hq + dir * 0.05));
                float m = max(hand, tail);
                if (pass == 0) { col *= 1.0 - m * mix(0.4, 0.2, uLight); continue; }
                if (m <= 0.0) break;
                float ridge = clamp(signed / max(wHalf, 1e-4), -1.0, 1.0);
                vec3 nh = normalize(vec3(-dir.y * ridge * 0.7, dir.x * ridge * 0.7, 1.0));
                vec3 hc = shadePolished(uAccent, nh, sp) * 1.25 + uAccent * 0.12;
                col = mix(col, hc, m);
            }
        }
    }

    // 歌词扇面：每句一根，从 R0 向外；当前句在三点钟方向
    float lit = 0.0;
    {
        vec2 q = p - hubC;
        float r = length(q);
        // 每句挂在半径 R0 的弧上（当前句在三点钟方向），字只跟着转三成多一点，不顺着半径倒下去，读起来是横的。
        // 当前句大、两边的句子小一圈并按离开的角度变淡（同一套字图，按行缩放）。
        // 翻译贴在当前句下面：当前句以下的几句整体往下多转 uGap，让出一条缝。
        float cut = -STEP * 0.42;
        float rowH = uFont * ${(ROW_PX / 100).toFixed(2)};
        float L = rowH * ${(ATLAS_W / ROW_PX).toFixed(1)};
        int kMax = uRes.x > 0.0 ? 3 : -4;
        for (int kk = -3; kk <= kMax; kk++) {
            float k = float(kk);
            float th = uTurn - k * STEP;
            th -= uGap * step(th, cut);
            float rowAng = abs(th);
            if (rowAng > 1.45) continue;
            float near = 1.0 - smoothstep(0.0, STEP * 0.9, rowAng);
            float dist = rowAng / STEP;
            float sc = mix(0.7 * max(0.7, 1.0 - dist * 0.08), 1.12, near);
            float ph = th * 0.35;
            float cph = cos(ph), sph = sin(ph);
            vec2 anchor = vec2(cos(th), sin(th)) * R0;
            vec2 d = q - anchor;
            float along = d.x * cph + d.y * sph;
            float perp = -d.x * sph + d.y * cph;
            float h = rowH * sc;
            vec2 tc = vec2(along / (L * sc), (k + 3.0 + 0.5 - perp / h) / ROWS);
            if (tc.x <= 0.0 || tc.x >= 1.0 || abs(perp) >= h * 0.5) continue;
            vec4 tx = texture(uText, tc);
            if (tx.r < 0.002) continue;
            int gid = int(texelFetch(uText, ivec2(tc * vec2(${ATLAS_W}.0, ROWS * ${ROW_PX}.0)), 0).g * 255.0 + 0.5);
            vec2 se = gid > 0 ? texelFetch(uGlyph, ivec2(gid, 0), 0).xy : vec2(-1e9);
            float fade = max(0.12, pow(max(cos(th * 0.75), 0.0), 2.5) * (1.0 - dist * 0.18)) * (1.0 - smoothstep(STEP * 2.6, STEP * 3.4, rowAng));
            float reveal = gid > 0 ? smoothstep(se.x - 0.1, se.x + 0.1, uTime) : 1.0;
            float singing = gid > 0 ? smoothstep(se.x - 0.08, se.x + 0.05, uTime) * (1.0 - smoothstep(se.y, se.y + 0.45, uTime)) : 0.0;
            float alpha = tx.r * mix(fade * mix(0.55, 0.85, uWaiting), 1.0, near) * mix(uWaiting + 0.25, 1.0, reveal);
            vec3 ink = mix(uInk, uAccent, singing);
            col = mix(col, ink, clamp(alpha, 0.0, 1.0));
            lit = max(lit, alpha * near);
        }
        // 当前句的指针线：从刻度环到字的起点
        float a0 = atan(q.y, q.x) - uTurn;
        float pointer = (1.0 - smoothstep(0.0011, 0.0011 + aa, abs(r * sin(a0)))) * step(0.388, r) * step(r * cos(a0), R0 - 0.012) * step(0.0, cos(a0));
        col = mix(col, uAccent, pointer * 0.7);
    }

    vec2 v = uv - vec2(0.35, 0.5);
    col *= 1.0 - dot(v, v) * mix(0.55, 0.25, uLight);
    if (uGrain > 0.0) col += (hash12(floor(gl_FragCoord.xy / 1.5) + uGrainStep * 11.0) - 0.5) * 0.03 * uGrain;
    outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

    // 烟纹场：低分辨率单独一遍
    const SMOKE_FRAG = `#version 300 es
precision highp float;
uniform vec2 uRes;
uniform float uTime;
uniform float uDrift;
uniform vec2 uTilt;
out vec4 outColor;
${Utils.NOISE_GLSL}
float fbm(vec2 p) {
    float v = 0.0, a = 0.5;
    for (int i = 0; i < 4; i++) { v += vnoise(p) * a; p = p * 2.03 + 7.1; a *= 0.5; }
    return v;
}
${FRAG.slice(FRAG.indexOf('// 表盘透视：把屏幕点'), FRAG.indexOf('// 一个齿轮：'))}
void main() {
    vec2 uv = gl_FragCoord.xy / uRes;
    float aspect = uRes.x / uRes.y;
    vec2 p = dialPoint(vec2(uv.x * aspect, uv.y), aspect);
    vec2 sp = p * 1.3 + vec2(uTime * 0.012, uDrift * 0.05);
    vec2 w = vec2(fbm(sp + uTime * 0.02), fbm(sp + 5.2 - uTime * 0.015));
    outColor = vec4(fbm(sp + w * 2.2), 0.0, 0.0, 1.0);
}`;
    const SMOKE_SCALE = 4;

    const createGl = (canvas) => {
        const gl = canvas.getContext('webgl2', {
            alpha: false, antialias: false, depth: false, stencil: false,
            premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: 'default'
        });
        if (!gl) return null;
        const { program, uniforms } = Utils.compileProgram(gl, VERT, FRAG, 'clockwork');
        const smoke = Utils.compileProgram(gl, VERT, SMOKE_FRAG, 'clockwork:smoke');
        gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        const texture = (filter, mip) => {
            const t = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, t);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mip ? gl.LINEAR_MIPMAP_LINEAR : filter);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            return t;
        };
        const slots = Array.from({ length: 2 }, () => ({ text: texture(gl.LINEAR, true), glyph: texture(gl.NEAREST, false), key: null, used: 0 }));
        const smokeTex = texture(gl.LINEAR, false);
        const smokeFbo = gl.createFramebuffer();
        return { gl, program, uniforms, smoke, smokeTex, smokeFbo, smokeSize: [0, 0], vao: gl.createVertexArray(), slots };
    };

    /* ───────────────────────── 舞台 ───────────────────────── */

    const createManager = (container, services) => {
        const mode = Utils.makeModeBase('clockwork', '时计', container, services);
        const canvas = createElement('canvas', 'clockwork-canvas');
        const kicker = createElement('div', 'clockwork-kicker', '时计');
        const translation = createElement('div', 'stage-translation clockwork-translation');
        const notice = createElement('div', 'clockwork-notice');
        notice.hidden = true;
        mode.root.append(canvas, kicker, translation, notice);
        const atlas = document.createElement('canvas');
        atlas.width = ATLAS_W;
        atlas.height = ROWS * ROW_PX;

        let glState = null;
        try { glState = createGl(canvas); } catch (error) { console.error(error); }
        if (!glState) {
            notice.hidden = false;
            notice.textContent = '这台电脑的显卡不支持 WebGL2，时计画不出来，请换一个舞台';
        }
        const reducedMotion = global.matchMedia?.('(prefers-reduced-motion: reduce)');
        const still = Utils.createStillGate();
        let sung = [];
        let sungFor = null;
        let paused = false;
        let latestFrame = null;
        let lastDraw = -Infinity;
        let colours = null;
        let caption = '';
        let lastTranslation = '';
        let lostContext = false;
        let idleHandle = 0;
        let glow = 0;
        let lastOnsets = -1;
        let beatTime = -Infinity;
        const stats = { builds: 0, buildMs: 0, draws: 0, index: -2 };

        const settings = () => {
            const tuning = mode.config.modes?.clockwork || {};
            return {
                fontScale: clamp(tuning.fontScale ?? 1, 0.65, 1.5),
                parallax: clamp(tuning.parallax ?? 1, 0, 2),
                waitingOpacity: clamp(tuning.waitingOpacity ?? 0.35, 0, 1),
                secondHand: tuning.secondHand !== false,
                smoke: clamp(tuning.smoke ?? 1, 0, 2),
                wireframe: tuning.wireframe !== false,
                tilt: tuning.perspective !== false,
                audioReactivity: clamp(tuning.audioReactivity ?? 1, 0, 2),
                grain: clamp(tuning.grain ?? 0.3, 0, 1),
                showTranslation: tuning.showTranslation !== false,
                reducedMotion: global.MusicStageRuntime.isReducedMotion(reducedMotion),
                quality: mode.config.quality || 'standard'
            };
        };

        const readColours = () => {
            const p = services?.app?.stagePalette || {};
            const light = Boolean(p.light);
            const bg = hexRgb(p.background, light ? [0.95, 0.94, 0.9] : [0.09, 0.1, 0.11]);
            colours = {
                light,
                field: light ? mixRgb(bg, [0.93, 0.9, 0.83], 0.5) : mixRgb(bg, [0.05, 0.045, 0.04], 0.55),
                ink: hexRgb(p.ink, light ? [0.1, 0.12, 0.12] : [0.95, 0.94, 0.9]),
                accent: hexRgb(p.accent, [0.95, 0.66, 0]),
                brass: [0.94, 0.75, 0.4],
                steel: [0.62, 0.64, 0.67]
            };
            mode.root.style.setProperty('--clockwork-field', `rgb(${colours.field.map(v => Math.round(v * 255)).join(',')})`);
        };

        let viewW = 0, viewH = 0;
        const resize = () => {
            const w = Math.max(1, mode.root.clientWidth || global.innerWidth || 1);
            const h = Math.max(1, mode.root.clientHeight || global.innerHeight || 1);
            viewW = mode.root.clientWidth || 0;
            viewH = mode.root.clientHeight || 0;
            const quality = mode.config.quality || 'standard';
            const dpr = Math.min(RATIO[quality] || 1.5, global.devicePixelRatio || 1);
            const scale = Math.min(dpr, Math.sqrt((PIXELS[quality] || PIXELS.standard) / (w * h)));
            const bw = Math.max(1, Math.round(w * scale)), bh = Math.max(1, Math.round(h * scale));
            if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; still.invalidate(); }
        };

        const ensureLines = (frame) => {
            if (sungFor === frame.lines) return;
            sung = sungLines(frame.lines);
            sungFor = frame.lines;
            glState?.slots.forEach((slot) => { slot.key = null; });
            Utils.loadLyricFont(frame.lines, [400], () => { if (mode.destroyed) return; glState?.slots.forEach((slot) => { slot.key = null; }); redraw(); }, frame.track?.title || '');
        };

        let cachedFamily = '';
        const family = () => {
            if (!cachedFamily) cachedFamily = global.getComputedStyle?.(mode.root).fontFamily || 'system-ui, sans-serif';
            return cachedFamily;
        };

        // 以第 index 句为中心的七行字图；只有中间那行写字编号
        const slotFor = (index, build = true, s = settings()) => {
            if (!glState) return null;
            // 一行字最长能占多少：从 R0 到窗口右边（留一点边）。窄窗口里长句缩小，不出画
            const aspect = canvas.width / Math.max(1, canvas.height);
            const avail = aspect - Math.min(0.3, aspect * 0.16) - 0.42 - 0.06;
            const fitPx = Math.round(clamp(avail * 100 / (0.052 * s.fontScale), 400, ATLAS_W - 24) / 40) * 40;
            const fam = family();
            const key = `${index}|${sung.length}|${fitPx}|${fam}`;
            const hit = glState.slots.find(slot => slot.key === key);
            if (hit) { hit.used = performance.now(); return hit; }
            if (!build) return null;
            const started = performance.now();
            const ctx = atlas.getContext('2d', { alpha: false });
            ctx.globalCompositeOperation = 'source-over';
            ctx.fillStyle = '#000';
            ctx.fillRect(0, 0, ATLAS_W, ROWS * ROW_PX);
            ctx.textBaseline = 'alphabetic';
            const data = new Float32Array(256 * 4);
            const base = 92;
            for (let row = 0; row < ROWS; row += 1) {
                const i = index + row - 3;
                let glyphs = null;
                let rowTimeline = null;
                if (i >= 0 && i < sung.length) {
                    rowTimeline = buildGlyphTimeline(sung[i]);
                    glyphs = rowTimeline.map(g => g.text);
                } else if (i === -1 && row === 3) {
                    const title = String(latestFrame?.track?.title || '').replace(/\.(mp3|flac|wav|m4a|ogg)$/i, '');
                    glyphs = title ? Array.from(title) : null;
                }
                if (!glyphs) continue;
                let size = base;
                ctx.font = `400 ${size}px ${fam}`;
                const width = ctx.measureText(glyphs.join('')).width;
                if (width > fitPx) { size = Math.floor(size * fitPx / width); ctx.font = `400 ${size}px ${fam}`; }
                const baseline = row * ROW_PX + ROW_PX * 0.5 + size * 0.36;
                let x = 4;
                let id = 0;
                const timeline = row === 3 ? rowTimeline : null;
                glyphs.forEach((text, gi) => {
                    const w = ctx.measureText(text).width;
                    if (timeline && text.trim()) {
                        id = Math.min(255, id + 1);
                        ctx.globalCompositeOperation = 'lighten';
                        ctx.fillStyle = `rgb(0,${id},0)`;
                        ctx.fillRect(Math.floor(x - 1), row * ROW_PX + 4, Math.ceil(w + 2), ROW_PX - 8);
                        data[id * 4] = timeline[gi].startTime;
                        data[id * 4 + 1] = timeline[gi].endTime;
                    }
                    ctx.globalCompositeOperation = 'lighter';
                    ctx.fillStyle = 'rgb(255,0,0)';
                    ctx.fillText(text, x, baseline);
                    x += w;
                });
            }
            const { gl } = glState;
            const busy = `${stats.index}|${sung.length}|${fitPx}|${fam}`;
            const slot = glState.slots.filter(sl => sl.key !== busy).sort((a, b) => a.used - b.used)[0] || glState.slots[0];
            gl.bindTexture(gl.TEXTURE_2D, slot.text);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas);
            gl.generateMipmap(gl.TEXTURE_2D);
            gl.bindTexture(gl.TEXTURE_2D, slot.glyph);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 256, 1, 0, gl.RGBA, gl.FLOAT, data);
            slot.key = key;
            slot.used = performance.now();
            stats.builds += 1;
            stats.buildMs = Math.round(performance.now() - started);
            return slot;
        };

        const cancelIdle = () => {
            if (!idleHandle) return;
            (global.cancelIdleCallback || global.clearTimeout)(idleHandle);
            idleHandle = 0;
        };

        const scheduleNext = (index, s = settings()) => {
            if (idleHandle || paused || !glState || index + 1 >= sung.length || slotFor(index + 1, false, s)) return;
            const run = () => { idleHandle = 0; if (!mode.destroyed && !paused && !lostContext) slotFor(index + 1, true); };
            idleHandle = global.requestIdleCallback ? global.requestIdleCallback(run, { timeout: 700 }) : global.setTimeout(run, 120);
        };

        const draw = (frame, s = settings()) => {
            if (!glState || lostContext) return;
            const { gl, program, uniforms: u, vao } = glState;
            const t = frame.playbackTime;
            const wheel = wheelAt(sung, t);
            const index = wheel.index;
            const slot = slotFor(index, true, s);
            if (!slot) return;
            stats.index = index;
            const turned = s.reducedMotion ? Math.max(index, -1) : wheel.turned;
            const audio = frame.audio || {};
            const bass = clamp((audio.bass || 0) * s.audioReactivity, 0, 1.5);
            glow = frame.isPlaying ? Math.max(bass, glow * 0.86) : glow;
            const tick = s.reducedMotion ? Math.floor(t) : escapement(t);
            // 一句转 STEP 弧度；每秒的擒纵也让主齿轮挪一点
            const gearAngle = turned * STEP + tick * 0.004;
            if (Number.isFinite(audio.onsets) && audio.onsets !== lastOnsets) {
                if (lastOnsets >= 0 && frame.isPlaying) beatTime = t;
                lastOnsets = audio.onsets;
            }
            const beat = !s.reducedMotion && t >= beatTime ? Math.exp(-(t - beatTime) * 5) * Math.min(1, s.audioReactivity) : 0;
            const shake = beat * 0.0025;

            gl.bindVertexArray(vao);
            const tiltX = s.reducedMotion || !s.tilt ? 0 : 0.26 * Math.sin(turned * 0.42 + 0.6);
            const tiltY = s.reducedMotion || !s.tilt ? 0 : 0.12 * Math.sin(turned * 0.29 + 2.1);
            if (s.smoke > 0) {
                const sw = Math.max(16, Math.ceil(canvas.width / SMOKE_SCALE)), sh = Math.max(9, Math.ceil(canvas.height / SMOKE_SCALE));
                if (glState.smokeSize[0] !== sw || glState.smokeSize[1] !== sh) {
                    gl.bindTexture(gl.TEXTURE_2D, glState.smokeTex);
                    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, sw, sh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
                    gl.bindFramebuffer(gl.FRAMEBUFFER, glState.smokeFbo);
                    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, glState.smokeTex, 0);
                    glState.smokeSize = [sw, sh];
                }
                gl.bindFramebuffer(gl.FRAMEBUFFER, glState.smokeFbo);
                gl.viewport(0, 0, sw, sh);
                const su = glState.smoke.uniforms;
                gl.useProgram(glState.smoke.program);
                Utils.bindNoise(gl, su.uNoise, 2);
                gl.uniform2f(su.uRes, sw, sh);
                gl.uniform1f(su.uTime, s.reducedMotion ? 0 : t);
                gl.uniform1f(su.uDrift, turned);
                gl.uniform2f(su.uTilt, tiltX, tiltY);
                gl.drawArrays(gl.TRIANGLES, 0, 3);
                gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            }
            gl.viewport(0, 0, canvas.width, canvas.height);
            gl.useProgram(program);
            gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, glState.smokeTex); gl.uniform1i(u.uSmokeTex, 3);
            gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, slot.text); gl.uniform1i(u.uText, 0);
            gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, slot.glyph); gl.uniform1i(u.uGlyph, 1);
            Utils.bindNoise(gl, u.uNoise, 2);
            gl.uniform2f(u.uRes, canvas.width, canvas.height);
            gl.uniform1f(u.uTime, t);
            gl.uniform1f(u.uTurn, (turned - Math.max(index, -1)) * STEP);
            gl.uniform1f(u.uGear, gearAngle);
            gl.uniform1f(u.uSecond, Math.PI / 2 - (tick % 60) / 60 * Math.PI * 2);
            gl.uniform1f(u.uFont, 0.052 * s.fontScale);
            gl.uniform1f(u.uParallax, s.parallax);
            gl.uniform1f(u.uGlow, glow);
            gl.uniform1f(u.uLight, colours.light ? 1 : 0);
            gl.uniform1f(u.uWaiting, s.waitingOpacity);
            gl.uniform1f(u.uSecondHand, s.secondHand ? 1 : 0);
            gl.uniform3fv(u.uField, colours.field);
            gl.uniform3fv(u.uInk, colours.ink);
            gl.uniform3fv(u.uAccent, colours.accent);
            gl.uniform3fv(u.uBrass, colours.brass);
            gl.uniform3fv(u.uSteel, colours.steel);
            gl.uniform1f(u.uGrain, s.grain);
            gl.uniform1f(u.uGrainStep, s.reducedMotion ? 0 : Math.floor(t * 6) % 64);
            gl.uniform1f(u.uBeat, beat);
            gl.uniform1f(u.uSmoke, s.smoke);
            gl.uniform1f(u.uWire, s.wireframe ? 1 : 0);
            gl.uniform2f(u.uShake, Math.sin(t * 91) * shake, Math.cos(t * 77) * shake);
            gl.uniform1f(u.uDrift, turned);
            // 镜头随歌慢慢换角度：每句转一格时表盘的倾角也跟着漂
            gl.uniform2f(u.uTilt, tiltX, tiltY);
            // 转动时缝先合上，停稳后再慢慢让开
            const since = index >= 0 ? t - sung[index].startTime : 0;
            const open = s.reducedMotion ? 1 : (1 - smooth01(since / 0.12)) + smooth01((since - TURN * 0.8) / (TURN * 0.35));
            const openK = clamp(open, 0, 1);
            gl.uniform1f(u.uGap, translation.hidden ? 0 : STEP * 0.38 * openK);
            gl.uniform1f(u.uMotion, s.reducedMotion ? 0 : 1);
            const op = (Math.round(smooth01((since - TURN * 0.8) / (TURN * 0.35)) * 10) / 10).toString();
            if (translation.style.opacity !== op) translation.style.opacity = op;
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            stats.draws += 1;
            placeTranslation(tiltX, tiltY, s.fontScale);
            scheduleNext(index, s);
        };

        // 翻译贴在当前句下面（跟着表盘的透视走），只在位置变了半个像素以上时才写样式
        let placed = '';
        const placeTranslation = (tiltX, tiltY, fontScale) => {
            if (translation.hidden) return;
            const W = viewW || mode.root.clientWidth || 0;
            const H = viewH || mode.root.clientHeight || 0;
            if (!W || !H) return;
            const aspect = W / H, D = 1.6;
            const hubX = Math.min(0.3, aspect * 0.16);
            // 表盘平面上的点 → 屏幕（dialPoint 的逆）
            const X2 = hubX + 0.425 - aspect / 2;
            const Y2 = -0.052 * fontScale * 0.7;
            const cx = Math.cos(tiltY), sx = Math.sin(tiltY), cy = Math.cos(tiltX), sy = Math.sin(tiltX);
            const denom1 = D + Y2 * sx;
            const Y = Y2 * D * cx / denom1;
            const X = X2 * D / denom1;
            const denom2 = D + X * sy;
            const x = (X * D * cy / denom2 + aspect / 2) * H;
            const y = (1 - (Y * D / denom2 + 0.5)) * H;
            const key = `${Math.round(x * 2)}|${Math.round(y * 2)}`;
            if (key === placed) return;
            placed = key;
            translation.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
        };

        const updateOverlay = (frame, s = settings()) => {
            const next = `时计 · ${Utils.lineCounter(frame)}`;
            if (next !== caption) { caption = next; kicker.textContent = next; }
            const text = s.showTranslation ? resolveSupplementalText(frame.activeLine) : '';
            if (text !== lastTranslation) { lastTranslation = text; translation.textContent = text; translation.hidden = !text; placed = ''; }
        };

        mode.updateFrame = (frame) => {
            if (mode.destroyed || paused) return;
            frame = Utils.withPlainLyrics(frame);   // 只有纯文本歌词时按时长铺开
            latestFrame = frame;
            if (!colours) readColours();
            const s = settings();
            ensureLines(frame);
            updateOverlay(frame, s);
            if (!glState || lostContext || !Runtime.programsReady(glState.gl, redraw)) return;
            const aim = 1000 / (FPS[s.quality] || 30);
            const now = frame.now ?? performance.now();
            if (now < lastDraw) lastDraw = -Infinity;
            if (frame.isPlaying && now - lastDraw < aim - 3) return;
            if (!frame.isPlaying && still.same(frame, `${canvas.width}x${canvas.height}|${stats.builds}`)) return;
            if (frame.isPlaying) still.invalidate();
            lastDraw = now - lastDraw < aim * 2 ? lastDraw + aim : now;
            draw(frame, s);
        };

        const redraw = () => { still.invalidate(); lastDraw = -Infinity; if (latestFrame) mode.updateFrame(latestFrame); };
        const updateConfig = mode.updateConfig;
        mode.updateConfig = (config) => { updateConfig(config); cachedFamily = ''; resize(); readColours(); redraw(); };
        mode.resize = () => { resize(); redraw(); };
        mode.suspend = () => { paused = true; cancelIdle(); mode.root.classList.add('is-suspended'); };
        mode.resume = () => { paused = false; mode.root.classList.remove('is-suspended'); redraw(); };
        mode.updateTheme = () => { cachedFamily = ''; readColours(); redraw(); };
        mode.getDebugSnapshot = () => ({
            initialized: Boolean(glState), ready: !glState || lostContext || stats.draws > 0 || Runtime.programsFailed(glState.gl),
            lines: sung.length, index: stats.index,
            builds: stats.builds, buildMs: stats.buildMs, draws: stats.draws, buffer: `${canvas.width}x${canvas.height}`
        });

        const onLost = (event) => { event.preventDefault(); lostContext = true; Runtime.cancelPrograms(glState?.gl); };
        const onRestored = () => { try { glState = createGl(canvas); lostContext = false; redraw(); } catch (error) { console.error(error); } };
        canvas.addEventListener('webglcontextlost', onLost);
        canvas.addEventListener('webglcontextrestored', onRestored);
        mode.scope.add(() => {
            canvas.removeEventListener('webglcontextlost', onLost);
            canvas.removeEventListener('webglcontextrestored', onRestored);
            cancelIdle();
            if (glState) {
                const { gl } = glState;
                Runtime.cancelPrograms(gl);
                glState.slots.forEach((slot) => { gl.deleteTexture(slot.text); gl.deleteTexture(slot.glyph); });
                gl.deleteProgram(glState.program);
                gl.deleteProgram(glState.smoke.program);
                gl.deleteTexture(glState.smokeTex);
                gl.deleteFramebuffer(glState.smokeFbo);
                gl.deleteVertexArray(glState.vao);
                Runtime.releaseWebGLContext(gl);
            }
            glState = null;
            atlas.width = atlas.height = 0;
        });

        resize();
        return mode;
    };

    global.MusicStageClockworkManager = Object.freeze({
        create: createManager,
        _test: Object.freeze({ lineIndexAt, wheelAt, escapement, settle })
    });
})(window);
