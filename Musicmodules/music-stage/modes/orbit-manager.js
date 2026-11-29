(function (global) {
    'use strict';

    /*
     * 回环（Orbit · 太空电梯无重力环形空间站交会）：
     * 观众置身于静谧攀升的太空电梯观景舱，沿修长深邃的纳米碳管主缆在失重深空中缓缓跃升：
     * - 所有环形空间站均采用纯粹、克制的同心圆环几何构型（双环、三环星盘、紧邻双轨、虚线遥测环、宽轨同步环）；
     * - 换句交会采用无缝零重力对接：下一座空间站从极低透明度的深空幽影中缓步浮现，伴随歌词逐字“填装”入轨、
     *   电梯双缆局部磁力节点光斑与前后弧穿缆遮挡，抵达对接点时与主环坐标/缩放/倾角/自转相位完全重合，
     *   由全息轮廓平滑实体化为 PBR 金属环并触发对称相位锁定扫描弧，上一座空间站同步由金属高光退回线框柔缓下沉；
     * - 自适应快慢句过渡窗口与 HUD 相对距离遥测联动，保持深邃、精密、无闪烁的科幻沉浸体验。
     */
    const Utils = global.MusicStageModeUtils;
    const Runtime = global.MusicStageRuntime;
    if (!Utils || !Runtime) throw new Error('MusicStageModeUtils and MusicStageRuntime must load before orbit-manager.js');
    const { clamp, createElement } = Utils;
    const { resolveSupplementalText, buildGlyphTimeline, readableText } = Runtime;

    const FPS = Object.freeze({ 'energy-saving': 24, standard: 30, ultimate: 60 });
    const PIXELS = Object.freeze({ 'energy-saving': 0.9e6, standard: 1.6e6, ultimate: 3.0e6 });
    const RATIO = Object.freeze({ 'energy-saving': 1, standard: 2, ultimate: 2 });
    const BLOOM = 0.56;
    const KNEE = [0.50, 0.30];
    const MAX_GLYPHS = 64;
    const CELL = 128;
    const GRID = 16;
    const FRONT = -Math.PI / 2;
    const SPAN = 0.84;
    const FADE = 1.45;           // 上一座空间站柔缓下沉离泊基准时长（按句长自适应）
    const LEAD_IN = 3.8;         // 下一座空间站提前在上方深空浮现交会的基准窗口（按句长自适应）
    const HANDOVER_Y = 0.044;    // 交接瞬间的精确轴向对接偏移
    const HANDOVER_SCALE = 0.955;// 交接瞬间的精确环轨缩放比

    const STATION_TYPES = Object.freeze([
        'HABITAT RING',
        'TRIPLE HALO',
        'DUAL TRACK',
        'OBSERVATORY RING',
        'GEO RING'
    ]);

    const ALTITUDE_PHASES = Object.freeze([
        { at: 0.0,  name: 'TROPOSPHERE',     km0: 12,   km1: 50 },
        { at: 0.22, name: 'STRATOSPHERE',    km0: 50,   km1: 100 },
        { at: 0.45, name: 'KARMAN LINE',     km0: 100,  km1: 420 },
        { at: 0.72, name: 'LOW EARTH ORBIT', km0: 420,  km1: 2400 },
        { at: 0.9,  name: 'GEO RING',        km0: 2400, km1: 35786 }
    ]);

    const hexRgb = (hex, fallback) => {
        const match = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
        if (!match) return fallback;
        const n = parseInt(match[1], 16);
        return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
    };
    const mixRgb = (a, b, k) => a.map((v, i) => v + (b[i] - v) * k);
    const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
    const normLine = line => String(line?.fullText || line?.original || '').replace(/[\s，。、,.!?！？…~～'"“”‘’()（）-]/g, '').toLowerCase();
    const chorusSet = (lines) => {
        const counts = new Map();
        (lines || []).forEach((line) => { const k = normLine(line); if (k) counts.set(k, (counts.get(k) || 0) + 1); });
        return new Set([...counts].filter(([, n]) => n >= 2).map(([k]) => k));
    };

    const altitudeInfo = (progress) => {
        const p = clamp(progress || 0, 0, 1);
        let idx = 0;
        for (let i = ALTITUDE_PHASES.length - 1; i >= 0; i -= 1) {
            if (p >= ALTITUDE_PHASES[i].at) { idx = i; break; }
        }
        const cur = ALTITUDE_PHASES[idx];
        const nextAt = ALTITUDE_PHASES[idx + 1]?.at ?? 1;
        const local = clamp((p - cur.at) / Math.max(1e-4, nextAt - cur.at), 0, 1);
        const km = Math.round(cur.km0 + (cur.km1 - cur.km0) * (local * local * (3 - 2 * local)));
        return { phase: cur.name, km };
    };

    // 确定性空间站构型编号（保证相邻两座空间站形态有微妙差异）
    const stationArch = (id) => {
        const n = Math.max(0, Math.floor(id));
        return (n * 2 + Math.floor(n / 5)) % STATION_TYPES.length;
    };

    // 与 Shader 保持一致的透视倾角因子（y = 0 时为 1.0，上方更扁、下方略张）
    const perspFlatForY = (y) => clamp(1.0 - y * 0.42, 0.72, 1.18);

    /* ───────────────────────── 轨道数学（保留完整兼容导出） ───────────────────────── */

    const sungLines = lines => (lines || []).filter(line => readableText(line.fullText));
    const lineIndexAt = (sung, t) => {
        let low = 0, high = sung.length - 1, result = -1;
        while (low <= high) {
            const mid = (low + high) >> 1;
            if (t >= sung[mid].startTime) { result = mid; low = mid + 1; } else high = mid - 1;
        }
        return result;
    };

    const arcLayout = (advances) => {
        const centres = [];
        let at = 0;
        advances.forEach((a, i) => {
            if (i > 0) at += a / 2;
            centres.push(at);
            at += a / 2;
        });
        return { centres, span: at };
    };

    const TABLE = 360;
    const ellipseTable = (A, B, out) => {
        let length = 0;
        out[0] = 0;
        for (let i = 1; i <= TABLE; i += 1) {
            const a0 = FRONT + ((i - 1) / TABLE) * Math.PI * 2;
            const a1 = FRONT + (i / TABLE) * Math.PI * 2;
            const m = (a0 + a1) / 2;
            length += Math.hypot(A * Math.sin(m), B * Math.cos(m)) * (1 + 0.36 * Math.sin(m)) * (a1 - a0);
            out[i] = length;
        }
        return length;
    };

    const thetaAlong = (table, perimeter, d) => {
        let x = d % perimeter;
        if (x < 0) x += perimeter;
        let low = 0, high = TABLE;
        while (high - low > 1) { const mid = (low + high) >> 1; if (table[mid] <= x) low = mid; else high = mid; }
        const f = (x - table[low]) / Math.max(1e-9, table[high] - table[low]);
        return FRONT + ((low + f) / TABLE) * Math.PI * 2;
    };

    const singingPosition = (glyphs, t) => {
        if (!glyphs.length) return 0;
        if (t < glyphs[0].start) return -clamp((glyphs[0].start - t) / 0.6, 0, 1) * 0.6;
        for (let i = 0; i < glyphs.length; i += 1) {
            const g = glyphs[i];
            const end = Math.max(g.end, g.start + 0.05);
            if (t < end) return i + clamp((t - g.start) / (end - g.start), 0, 1);
            const next = glyphs[i + 1];
            if (next && t < next.start) return i + 1;
        }
        return glyphs.length;
    };

    const arcAt = (centres, g) => {
        if (!centres.length) return 0;
        if (g <= 0) return centres[0] + g * (centres[1] !== undefined ? centres[1] - centres[0] : 0.2);
        const i = Math.min(centres.length - 1, Math.floor(g));
        const next = centres[i + 1] ?? centres[i] + (centres[i] - (centres[i - 1] ?? centres[i] - 0.2));
        return centres[i] + (next - centres[i]) * (g - i);
    };

    const project = (theta, A, B, roll) => {
        const x = Math.cos(theta) * A;
        const y = Math.sin(theta) * B;
        const z = Math.sin(theta);
        const s = 1 / (1 + 0.36 * z);
        const c = Math.cos(roll), sn = Math.sin(roll);
        return { x: x * c - y * sn, y: x * sn + y * c, z, s };
    };

    /* ───────────────────────── WebGL2 着色器 ───────────────────────── */

    const FIELD_VERT = `#version 300 es
void main() {
    vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
    gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

    const FIELD_FRAG = `#version 300 es
precision highp float;
uniform vec2 uRes;
uniform vec2 uCentre;
uniform vec2 uAxes;        // 当前基准环轨半轴（屏幕高）
uniform float uRoll;
uniform float uSpin;
uniform float uAxis;
uniform float uGlow;
uniform float uLight;
uniform vec3 uField;
uniform vec3 uInk;
uniform vec3 uAccent;
uniform float uBeat;
uniform float uChorus;
uniform float uTime;
uniform float uNebula;
uniform float uChange;
uniform float uTravel;     // 太空电梯平稳累计攀升位移
uniform float uSpeed;      // 柔和的穿梭速度调制
uniform float uProgress;   // 歌曲海拔进度（0..1）
uniform float uFocus;      // 演唱焦点激活度（0..1）
uniform float uStationId;  // 当前空间站构型编号（0..4）
uniform float uCurOffset;  // 当前空间站入轨合拢时的极柔和单向缓动偏移（与 uNextStation 首尾衔接）
uniform float uCurScale;   // 当前空间站入轨缩放（0.955 -> 1.0）
uniform float uCurMat;     // 当前空间站由全息轮廓实体化为 PBR 金属的进度（0..1）
uniform float uDockGlow;   // 对接合拢时柔和的呼吸光晕
uniform vec2 uLockSweep;   // (扫描弧角进度 0..1, 可见强度 0..1) — 对称相位锁定扫描弧
uniform vec4 uPrevStation; // (构型编号, 沿轴位移Y, 透视缩放, 可见度) — 柔缓下沉的上一座空间站
uniform float uPrevMetal;
uniform float uBreak; // 仅在旧站脱离主轨后推进
uniform vec4 uNextStation; // (构型编号, 沿轴位移Y, 透视缩放, 可见度) — 远处悄然接近的下一座空间站
out vec4 outColor;

const float TAU = 6.2831853;
const float PI = 3.14159265;

float hash12(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}

${Utils.NOISE_GLSL}

const vec3 TOP_DIR = vec3(0.152349, 0.761745, -0.629709);

vec3 keyDir() {
    float a = -0.48 + 0.18 * sin(uTime * 0.06);
    return normalize(vec3(sin(a) * 0.82, 0.64, 0.70));
}

vec3 studio(vec3 r, vec3 kDir, vec3 coolRim) {
    vec3 c = mix(uField * 0.65 + vec3(0.025, 0.032, 0.048), uField * 0.88 + vec3(0.12), uLight) * (0.55 + 0.45 * r.y);
    float top = smoothstep(0.52, 0.92, dot(r, TOP_DIR));
    c += vec3(0.96, 0.92, 0.82) * top * 1.1;
    float kd = dot(r, kDir);
    c += vec3(1.0, 0.94, 0.84) * smoothstep(0.80, 0.96, kd) * 2.4;
    c += vec3(1.0, 0.95, 0.90) * smoothstep(0.32, 0.95, kd) * 0.20;
    float stripR = (1.0 - smoothstep(0.03, 0.13, abs(r.x - 0.70))) * smoothstep(-0.35, 0.45, r.y);
    c += coolRim * stripR * 0.95;
    float stripL = (1.0 - smoothstep(0.02, 0.11, abs(r.x + 0.78))) * smoothstep(-0.5, 0.3, r.y);
    c += mix(vec3(1.0, 0.86, 0.68), uAccent, 0.45) * stripL * 0.58;
    c += uAccent * smoothstep(0.05, -0.82, r.y) * (0.30 + uGlow * 0.20);
    return c;
}

float ellipseDist(vec2 pt, vec2 ax) {
    float e = length(pt / ax);
    return (e - 1.0) * e / max(length(pt / (ax * ax)), 1e-4);
}

// 渲染「柔缓离泊」或「远处接近」的纯粹同心环空间站：
// - arcPass < 0.0 仅绘制后半弧（在电梯缆绳后方），arcPass > 0.0 仅绘制前半弧（穿缆压过缆绳）
// - 随轴向距离动态引入光学景深散焦（DoF），并与主环保持自转相位与巡航光珠数一致
// - metalSheen > 0 时叠加金属边缘高光，抹平线框与 PBR 实体之间的材质断层
vec3 renderTransitStation(vec2 q, vec2 baseAxes, vec4 st, float spin, float aa, vec3 coolIce, float arcPass, float metalSheen) {
    float vis = st.w;
    if (vis <= 0.003) return vec3(0.0);

    float arch = floor(st.x + 0.5);
    float scale = st.z;
    float perspFlat = clamp(1.0 - st.y * 0.42, 0.72, 1.18);
    vec2 ax = baseAxes * scale * vec2(1.0, perspFlat);
    vec2 sq = q - vec2(0.0, st.y);
    if (length(sq / max(ax, vec2(1e-4))) > 1.42) return vec3(0.0);

    // 柔滑的前后弧分层遮罩，使电梯主缆自然穿过圆环中心
    float backMask = smoothstep(-0.012, 0.012, sq.y);
    float passMask = arcPass < 0.0 ? backMask : (1.0 - backMask);
    if (passMask <= 0.002) return vec3(0.0);

    float th = atan(sq.y / max(ax.y, 1e-4), sq.x / max(ax.x, 1e-4));
    float rFront = 0.40 + 0.60 * smoothstep(0.20, -0.20, sq.y / max(ax.y, 1e-3));

    // 与主环完全一致的内环比例与第三层辅助细环
    float innerRatio = 0.82;
    float thirdRatio = 0.0;
    float dashPattern = 1.0;
    if (arch < 0.5) {
        innerRatio = 0.82;
    } else if (arch < 1.5) {
        innerRatio = 0.86;
        thirdRatio = 0.70;
    } else if (arch < 2.5) {
        innerRatio = 0.90;
        thirdRatio = 1.055;
    } else if (arch < 3.5) {
        innerRatio = 0.78;
        thirdRatio = 0.89;
        dashPattern = smoothstep(-0.10, 0.25, sin((th - spin * 0.6) * 36.0));
    } else {
        innerRatio = 0.85;
        thirdRatio = 0.75;
    }

    // 距离越远或离泊越深，边缘越柔和（光学景深散焦 DoF）
    float dof = clamp(abs(st.y) * 2.1, 0.0, 1.0);
    float aaEff = aa * (1.0 + dof * 2.6);

    float dOuter = ellipseDist(sq, ax);
    float dInner = ellipseDist(sq, ax * innerRatio);
    float lw = (0.0018 + 0.0038 * scale) * (1.0 + dof * 0.35);

    float outerLine = 1.0 - smoothstep(lw * 0.65, lw * 0.65 + aaEff * 1.5, abs(dOuter));
    float innerLine = (1.0 - smoothstep(lw * 0.36, lw * 0.36 + aaEff * 1.35, abs(dInner))) * 0.74;
    float thirdLine = 0.0;
    if (thirdRatio > 0.1) {
        float dThird = ellipseDist(sq, ax * thirdRatio);
        thirdLine = (1.0 - smoothstep(lw * 0.26, lw * 0.26 + aaEff * 1.25, abs(dThird))) * 0.52 * dashPattern;
    }

    float halo = exp(-dOuter * dOuter / (0.00022 + 0.00045 * scale + dof * 0.00045)) * 0.18
               + exp(-dInner * dInner / (0.00016 + dof * 0.00022)) * 0.075;

    // 接近末尾 / 离泊初期的金属质感余韵（与主环黄铜/钛金反光无缝过渡）
    vec3 brassTint = mix(vec3(0.95, 0.77, 0.44), uAccent, 0.28);
    float rimSpec = (0.45 + 0.55 * max(cos(th + 0.65), 0.0)) * metalSheen;

    // 与主环统一的巡航光珠数量和角相位（交接时不跳位）
    float nBeads = 5.0 + mod(arch, 4.0);
    float beadA = th - spin;
    float bIdx = floor(beadA / TAU * nBeads + 0.5);
    float bTh = spin + bIdx * TAU / nBeads;
    vec2 bPos = vec2(cos(bTh), sin(bTh)) * ax;
    vec2 bd = sq - bPos;
    float bead = exp(-dot(bd, bd) / (0.000042 * scale + 0.000018 + dof * 0.000035));

    vec3 holoCol = mix(coolIce, uAccent, mod(arch, 2.0) < 0.5 ? 0.36 : 0.58);
    vec3 stCol = mix(holoCol, brassTint, clamp(metalSheen * 0.72, 0.0, 0.78));
    float bright = mix(1.0, 0.42, uLight) * vis * rFront * passMask;

    vec3 res = stCol * (outerLine * (0.56 + rimSpec * 0.55) + innerLine * 0.42 + thirdLine * 0.38 + halo) * bright;
    res += mix(uInk, uAccent, 0.45) * bead * (0.52 + metalSheen * 0.35) * vis * passMask * mix(1.0, 0.42, uLight);
    return res;
}

// 前后弧独立分段。碎片仅沿局部轴掉落，故 x 列在逆变换前后不变。
vec3 departingArc(vec2 q, float side, float aa, vec3 ice) {
    if (uPrevStation.w <= 0.003) return vec3(0.0);
    if (uBreak > 0.0) {
        float x = q.x / (uAxes.x * uPrevStation.z);
        float band = x * 6.0;
        float cell = floor(band);
        float salt = side * 13.0 + uPrevStation.x * 7.0;
        // 相邻弧段共享同一断口；边界只在自己的单元内游走，不会交叉。
        float seam = cell + 0.92 * hash12(vec2(cell, salt));
        float id = band < seam ? cell - 1.0 : cell;
        float left = id + 0.92 * hash12(vec2(id, salt));
        float right = id + 1.0 + 0.92 * hash12(vec2(id + 1.0, salt));
        float mid = 0.5 * (left + right);
        float seed = hash12(vec2(id + 41.0, salt));
        float origin = sin(uPrevStation.x * 2.4 + 0.7) * 0.72;
        float delay = abs(mid / 6.0 - origin) * 0.31 + seed * 0.10 + (side + 1.0) * 0.03;
        float age = max(0.0, uBreak - delay);
        q.y += 0.60 * age * age + age * (0.03 + 0.09 * seed);
        q.y += (band - mid) * (seed - 0.5) * age * 0.11;
        if (min(band - left, right - band) < age * 0.11) return vec3(0.0);
    }
    return renderTransitStation(q, uAxes, uPrevStation, uSpin, aa, ice, side, uPrevMetal);
}

void main() {
    vec2 uv = gl_FragCoord.xy / uRes;
    float aspect = uRes.x / uRes.y;
    vec2 p = vec2(uv.x * aspect, uv.y);
    float aa = 1.5 / uRes.y;

    vec2 d0 = p - uCentre;
    float cr = cos(uRoll), sr = sin(uRoll);
    vec2 q = vec2(d0.x * cr + d0.y * sr, -d0.x * sr + d0.y * cr);

    vec3 coolIce = mix(vec3(0.55, 0.78, 0.98), uInk, 0.28);
    vec3 rimCol = mix(coolIce, uAccent, 0.34 + uChorus * 0.24);

    // 1. 深邃沉静的宇宙底色与海拔微过渡
    float altFade = smoothstep(0.0, 0.85, uProgress);
    vec3 zenith = mix(uField * 0.88, uField * 0.68, altFade);
    vec3 nadir = mix(mix(uField, coolIce * 0.28, 0.16 * (1.0 - uLight)), uField * 1.12, altFade);
    vec3 col = mix(nadir, zenith, clamp(uv.y * 1.15, 0.0, 1.0));
    col += uAccent * mix(0.045, 0.02, uLight) * exp(-dot(d0, d0) * 2.8) * (1.0 + uChorus * 0.75 + uDockGlow * 0.35);

    // 2. 下方行星弧线与温柔的大气边缘光
    {
        float pRadius = mix(2.35, 1.55, altFade);
        vec2 pCentre = vec2(0.0, -pRadius - mix(0.32, 0.46, altFade));
        float distPlanet = length(q - pCentre) - pRadius;
        float bodyMask = 1.0 - smoothstep(-aa * 2.0, aa * 2.0, distPlanet);
        vec3 planetDark = mix(uField * 0.45, mix(uField, coolIce, 0.12), uLight);
        col = mix(col, planetDark, bodyMask * mix(0.72, 0.25, uLight));
        float atmo = exp(-max(distPlanet, 0.0) * mix(16.0, 26.0, altFade)) * smoothstep(-0.04, 0.0, distPlanet);
        float limb = exp(-abs(distPlanet) * 145.0);
        float sunSide = smoothstep(-0.85, 0.65, q.x + 0.15 * sin(uTime * 0.10));
        vec3 atmoCol = mix(coolIce, uAccent, 0.32 + 0.36 * sunSide);
        col += atmoCol * (atmo * (0.20 + uChorus * 0.12) + limb * (0.42 + uGlow * 0.18)) * mix(1.0, 0.35, uLight);
    }

    // 3. 轻柔流动的深空星云与细腻克制的垂直微光星流
    if (uNebula > 0.0) {
        vec2 flowUv = vec2(q.x * 2.1, q.y * 1.5 + uTravel * 0.14);
        vec2 warp = vec2(vnoise(flowUv * 1.4 + 3.1), vnoise(flowUv * 1.4 - 4.7)) * 0.55;
        float neb = vnoise((flowUv + warp) * 1.8) * 0.62 + vnoise((flowUv - warp) * 4.2 + uTime * 0.025) * 0.38;
        neb = smoothstep(0.48, 0.94, neb) * smoothstep(1.15, 0.12, length(d0));
        col += mix(coolIce, uAccent, 0.45 + 0.22 * sin(q.y * 3.0 + uTime * 0.12)) * neb * mix(0.065, 0.028, uLight) * uNebula * (1.0 + uChorus * 1.2);

        float streakStretch = 1.0 + uSpeed * 4.2 + uChorus * 2.0 + uChange * 1.6;
        for (int layer = 0; layer < 2; layer++) {
            float fl = float(layer);
            float scaleX = layer == 0 ? 56.0 : 96.0;
            float scaleY = (layer == 0 ? 32.0 : 54.0) / (1.0 + streakStretch * 0.16);
            float vShift = uTravel * (layer == 0 ? 2.1 : 1.15);
            vec2 sp = vec2(q.x * scaleX, q.y * scaleY + vShift);
            vec2 cell = floor(sp);
            vec2 f = fract(sp) - 0.5;
            float rnd = hash12(cell + fl * 37.1);
            if (rnd > 0.955) {
                float ox = (hash12(cell + 11.3) - 0.5) * 0.65;
                float dx = abs(f.x - ox) * (layer == 0 ? 20.0 : 26.0);
                float dy = abs(f.y) * (4.8 / (1.0 + streakStretch * 0.14));
                float spark = exp(-(dx * dx + dy * dy * 1.6));
                float twinkle = 0.55 + 0.45 * sin(uTime * (1.8 + fl) + rnd * 45.0);
                vec3 sCol = mix(uInk, mix(coolIce, uAccent, hash12(cell + 7.7)), 0.34);
                col += sCol * spark * twinkle * (0.20 + uSpeed * 0.18) * mix(1.0, 0.30, uLight) * min(uNebula, 1.5);
            }
        }
    }

    // 4. 太空电梯双缆（叠加过站局部磁力耦合光斑，空间站经过时实时点亮对应缆段）
    vec3 shaftCol = vec3(0.0);
    if (uAxis > 0.5) {
        float perspSpread = 1.0 + clamp(-q.y * 0.22, -0.18, 0.30);
        float cableOffset = 0.015 * perspSpread;
        float dCore = abs(q.x);
        float dRail = min(abs(q.x + cableOffset), abs(q.x - cableOffset));

        float pulseWave = pow(max(0.5 + 0.5 * sin(q.y * 9.5 + uTravel * 4.2), 0.0), 5.0);
        float cableMask = 1.0 - smoothstep(0.0011, 0.0011 + aa, dRail);
        float coreLine = exp(-dCore * dCore / (0.000010 + uBeat * 0.000012));
        float coreHalo = exp(-dCore * dCore / (0.00055 + uGlow * 0.0006));
        float trussFade = smoothstep(0.95, 0.14, abs(q.y));
        float rungPhase = fract(q.y * 5.2 + uTravel * 1.35);
        float rung = (1.0 - smoothstep(0.018, 0.05, abs(rungPhase - 0.5))) * (1.0 - smoothstep(cableOffset, cableOffset + aa, dCore));

        // 局部磁力耦合节点：随接近/离泊/合拢空间站的 Y 坐标在缆绳上滑动
        float nextNode = uNextStation.w * exp(-pow(q.y - uNextStation.y, 2.0) / 0.0048);
        float prevNode = uPrevStation.w * exp(-pow(q.y - uPrevStation.y, 2.0) / 0.0068);
        float curNode  = uDockGlow * exp(-pow(q.y - uCurOffset, 2.0) / 0.0040);
        float nodeBoost = nextNode * 0.85 + prevNode * 0.50 + curNode * 1.05;
        float nodeHalo = exp(-dCore * dCore / 0.00042) * nodeBoost;

        vec3 coreCol = mix(coolIce, uAccent, 0.48 + uChorus * 0.22);
        shaftCol += coreCol * coreHalo * (0.075 + uGlow * 0.07 + uSpeed * 0.05 + pulseWave * 0.07) * trussFade * mix(1.0, 0.38, uLight);
        shaftCol += mix(coolIce, uAccent, 0.42) * nodeHalo * 0.42 * mix(1.0, 0.38, uLight);
        shaftCol += mix(uInk, coreCol, 0.52) * coreLine * (0.22 + pulseWave * 0.24 + uBeat * 0.16 + nodeBoost * 0.58) * trussFade;
        shaftCol += mix(vec3(0.75, 0.80, 0.88), uInk, 0.35) * (cableMask * (0.36 + nodeBoost * 0.48) + rung * 0.14) * trussFade * mix(1.0, 0.48, uLight);
    }

    // 5A. 过渡空间站「后半弧」（位于电梯缆绳后方）
    float nextMetal = smoothstep(0.55, 1.0, uNextStation.w) * 0.55;
    if (uAxis > 0.5) {
        col += renderTransitStation(q, uAxes, uNextStation, uSpin, aa, coolIce, -1.0, nextMetal);
        col += departingArc(q, -1.0, aa, coolIce);
    }

    // 6. 当前对接的主环形空间站（与过渡环首尾几何/相位精确对齐，并由全息轮廓平滑实体化为 PBR 金属）
    vec2 hq = q - vec2(0.0, uCurOffset);
    float curPersp = clamp(1.0 - uCurOffset * 0.42, 0.72, 1.18);
    vec2 curAxes = uAxes * uCurScale * vec2(1.0, curPersp);
    float arch = floor(uStationId + 0.5);
    float theta = atan(hq.y / curAxes.y, hq.x / curAxes.x);
    float depth = sin(theta);
    float front = 0.5 - depth * 0.5;
    float ci = clamp(curAxes.y / max(curAxes.x, 1e-4), 0.05, 1.0);
    float si = sqrt(1.0 - ci * ci);
    vec3 R = vec3(cos(theta), sin(theta) * ci, -sin(theta) * si);
    vec3 N = vec3(0.0, si, ci);
    vec2 toScreen = vec2(cr, sr);
    float persp = 0.75 + front * 0.50;

    float frontAlign = pow(clamp(-depth, 0.0, 1.0), 5.0);
    float dockGlow = frontAlign * (0.42 + 0.52 * uFocus + uGlow * 0.28) + uDockGlow * 0.28;

    // 电梯缆绳叠加在过渡环后半弧之上、主环后半弧之上
    col += shaftCol * (depth > 0.0 ? 0.92 : 0.36);

    // 5B. 过渡空间站「前半弧」（真正穿缆压过电梯主缆）
    if (uAxis > 0.5) {
        col += renderTransitStation(q, uAxes, uNextStation, uSpin, aa, coolIce, 1.0, nextMetal);
        col += departingArc(q, 1.0, aa, coolIce);
    }

    // 实体化初期保留一层全息底稿，随 uCurMat 0->1 平滑交给 PBR 金属（零闪烁）
    if (uCurMat < 0.995) {
        vec4 curHolo = vec4(uStationId, uCurOffset, uCurScale, (1.0 - uCurMat) * 0.92);
        col += renderTransitStation(q, uAxes, curHolo, uSpin, aa, coolIce, -1.0, 0.55 + uCurMat * 0.35);
        col += renderTransitStation(q, uAxes, curHolo, uSpin, aa, coolIce,  1.0, 0.55 + uCurMat * 0.35);
    }

    float innerScale = 0.82;
    float auxScale = 0.0;
    float auxDash = 1.0;
    if (arch < 0.5) {
        innerScale = 0.82;
    } else if (arch < 1.5) {
        innerScale = 0.86;
        auxScale = 0.70;
    } else if (arch < 2.5) {
        innerScale = 0.90;
        auxScale = 1.055;
    } else if (arch < 3.5) {
        innerScale = 0.78;
        auxScale = 0.89;
        auxDash = smoothstep(-0.10, 0.25, sin((theta - uSpin * 0.6) * 36.0));
    } else {
        innerScale = 0.85;
        auxScale = 0.75;
    }

    vec3 brass = mix(vec3(0.95, 0.77, 0.44), uAccent, 0.26);
    vec3 titanium = mix(vec3(0.68, 0.74, 0.82), coolIce, 0.22);
    vec3 sN = vec3(0.0, 0.0, 1.0), sF0 = brass, sBase = vec3(0.0);
    float sA = 0.0, sDim = 1.0, sLip = 0.0, sTop = 0.0;

    // 精致的第三层同心辅助细环
    if (auxScale > 0.1) {
        float dAux = ellipseDist(hq, curAxes * auxScale);
        float hwAux = 0.0014 * persp;
        float auxLine = (1.0 - smoothstep(hwAux, hwAux + aa * 1.2, abs(dAux))) * auxDash;
        float auxGlow = exp(-dAux * dAux / 0.00014) * auxDash;
        vec3 auxCol = mix(coolIce, uAccent, arch < 2.5 ? 0.35 : 0.55);
        col += auxCol * (auxLine * 0.42 + auxGlow * 0.08) * (0.42 + front * 0.58) * uCurMat * mix(1.0, 0.42, uLight);
    }

    for (int k = 0; k < 2; k++) {
        float scale = k == 0 ? 1.0 : innerScale;
        vec2 ax = curAxes * scale;
        float d = ellipseDist(hq, ax);
        float hw = (k == 0 ? 0.0064 : 0.0031) * persp * (1.0 + dockGlow * 0.08);
        float cover = (1.0 - smoothstep(hw - aa * 0.5, hw + aa * 0.5, abs(d))) * (k == 0 ? 1.0 : 0.88) * (0.56 + front * 0.44) * uCurMat;

        float gTight = exp(-d * d / (0.00032 + uGlow * 0.00045 + uDockGlow * 0.00055));
        float gWide = exp(-d * d / (0.0018 + uGlow * 0.0022 + uChorus * 0.0022));
        vec3 ringGlowCol = mix(uAccent, coolIce, k == 0 ? 0.12 : 0.62);
        float lightScale = 1.0 - uLight * 0.52;
        col += ringGlowCol * gTight * (k == 0 ? 1.0 : 0.45) * (0.18 + front * 0.62 + dockGlow * 0.42) * (0.035 + uGlow * 0.09 + uDockGlow * 0.07) * uCurMat * lightScale;
        if (k == 0) {
            col += mix(uAccent, uInk, clamp(dockGlow * 0.3, 0.0, 0.5)) * gWide * (0.16 + front * 0.52 + dockGlow * 0.5) * (0.04 + uGlow * 0.08 + uChorus * 0.08) * uCurMat * lightScale;
        }

        if (cover > sA) {
            float u = clamp(d / hw, -1.0, 1.0);
            float groove = sin(floor((u + 1.0) * 10.0) * 12.9898 + float(k) * 4.0) * 0.5;
            float uu = clamp(u + groove * 0.10, -1.0, 1.0) * clamp(hw / (3.0 * aa), 0.4, 1.0);
            sN = R * uu + N * sqrt(max(1.0 - uu * uu, 0.0));
            sN.xy = vec2(sN.x * toScreen.x - sN.y * toScreen.y, sN.x * toScreen.y + sN.y * toScreen.x);
            sF0 = k == 0 ? (mod(arch, 2.0) < 0.5 ? brass : mix(brass, titanium, 0.30)) : titanium;
            sA = cover;
            sTop = depth > 0.0 ? 0.0 : 2.0;
            sDim = 0.58 + 0.42 * smoothstep(1.0, 0.68, abs(u));
            sLip = 0.0;
            sBase = k == 0 ? uAccent * dockGlow * 0.28 : coolIce * dockGlow * 0.20;
            if (k == 0) {
                float a = (theta - uSpin) / TAU * 72.0;
                float f = fract(a) - 0.5;
                float major = 1.0 - step(0.01, mod(floor(a + 0.5), 6.0));
                float arc = TAU * length(curAxes) * 0.7 / 72.0;
                float wTick = (major > 0.5 ? 0.0012 : 0.0006) * persp;
                float reach = major > 0.5 ? 0.65 : 0.32;
                float inBand = 1.0 - smoothstep(reach, reach + 0.12, abs(u));
                float notch = (1.0 - smoothstep(wTick, wTick + aa, abs(f) * arc)) * inBand;
                float lip = (1.0 - smoothstep(0.0, wTick + aa, abs(f * arc + wTick * 1.6))) * inBand;
                sDim *= mix(1.0, 0.26, notch * (major > 0.5 ? 0.85 : 0.45));
                sLip = lip * 0.26 * (1.0 - notch);
            }
        }
    }

    // 中心电梯枢纽黄铜球
    if (uAxis > 0.5) {
        vec2 hubD = hq;
        float rb = 0.0145 * (1.0 + uBeat * 0.08);
        float sc = (1.0 - smoothstep(rb - aa, rb + aa, length(hubD))) * (0.35 + 0.65 * uCurMat);
        bool over = sTop < 1.5;
        if (sc > 0.0 && (over || sc > sA)) {
            vec2 v = hubD / rb;
            sN = vec3(v, sqrt(max(1.0 - dot(v, v), 0.0)));
            sF0 = brass; sA = sc; sTop = 1.0; sDim = 1.08; sLip = 0.0;
            sBase = uAccent * (0.12 + uGlow * 0.18 + uDockGlow * 0.20);
        }
    }

    // 外环巡航釉彩小珠 + 内环轻盈反向尾迹
    vec3 kDir = vec3(0.0);
    bool hasKDir = false;
    {
        float nBeads = 5.0 + mod(arch, 4.0);
        float a = theta - uSpin;
        float idx = floor(a / TAU * nBeads + 0.5);
        float tc = uSpin + idx * TAU / nBeads;
        vec2 cq = vec2(cos(tc), sin(tc)) * curAxes;
        float fb = 0.5 - sin(tc) * 0.5;
        float rb = 0.0068 * (0.75 + fb * 0.5);
        vec2 v = (hq - cq) / rb;
        float r2 = dot(v, v);
        float cover = (1.0 - smoothstep(1.0 - aa / rb, 1.0 + aa / rb, sqrt(r2))) * (0.62 + fb * 0.38) * uCurMat;
        if (cover > 0.0) {
            kDir = keyDir();
            hasKDir = true;
            sN = vec3(v, sqrt(max(1.0 - r2, 0.0)));
            sN.xy = vec2(sN.x * toScreen.x - sN.y * toScreen.y, sN.x * toScreen.y + sN.y * toScreen.x);
            sBase = mix(uAccent, uInk, 0.20) * (0.24 + 0.76 * max(dot(sN, kDir), 0.0));
            sF0 = vec3(0.05); sA = max(sA * (1.0 - cover), cover); sTop = 3.0; sDim = 1.3; sLip = 0.0;
        }

        float podAngle = -uSpin * 1.25 + 1.2 + arch;
        float podDiff = mod(theta - podAngle + TAU, TAU);
        float podTail = exp(-podDiff * 5.8) * step(podDiff, 1.4);
        float dInner = abs(ellipseDist(hq, curAxes * innerScale));
        col += mix(coolIce, uInk, 0.32) * exp(-dInner * dInner / 0.000016) * podTail * 0.38 * uCurMat * mix(1.0, 0.38, uLight);
    }

    if (sA > 0.0) {
        if (!hasKDir) kDir = keyDir();
        sN = normalize(sN);
        vec3 r = reflect(vec3(0.0, 0.0, -1.0), sN);
        vec3 F = sF0 + (1.0 - sF0) * pow(clamp(1.0 - max(sN.z, 0.0), 0.0, 1.0), 5.0);
        vec3 env = studio(r, kDir, rimCol);
        vec3 lit = sTop > 2.5
            ? sBase + F * env * sDim
            : (F * env + sF0 * mix(0.05, 0.13, uLight)) * sDim + sF0 * sLip + sBase;
        col = mix(col, lit, sA);
    }

    // 对称相位锁定扫描弧（对接瞬间从正前方 -PI/2 向两侧对称扫过 180° 并在背面合拢）
    if (uLockSweep.y > 0.005) {
        float fromFront = abs(atan(hq.x / max(curAxes.x, 1e-4), -hq.y / max(curAxes.y, 1e-4)));
        float sweepTarget = uLockSweep.x * PI;
        float angularBand = exp(-pow(fromFront - sweepTarget, 2.0) / 0.075);
        float dOuter = abs(ellipseDist(hq, curAxes));
        float dInner = abs(ellipseDist(hq, curAxes * innerScale));
        float railBand = exp(-dOuter * dOuter / 0.000048) + exp(-dInner * dInner / 0.000032) * 0.55;
        vec3 sweepCol = mix(coolIce, mix(uAccent, uInk, 0.32), smoothstep(0.15, 0.85, uLockSweep.x));
        col += sweepCol * railBand * angularBand * uLockSweep.y * 0.85 * mix(1.0, 0.45, uLight);
    }

    if (sTop < 1.5 && uAxis > 0.5) {
        col += shaftCol * 0.42 * (1.0 - sA * 0.65);
    }

    // 7. 柔和鼓点扩散光环 + 副歌微雾
    if (uBeat > 0.01) {
        float sc = 1.0 + (1.0 - uBeat) * 0.48;
        float dist = abs(ellipseDist(hq, curAxes * sc));
        col += mix(uInk, uAccent, 0.55) * exp(-dist * dist / 0.000022) * uBeat * uBeat * 0.38 * mix(1.0, 0.42, uLight);
    }
    if (uChorus > 0.01) {
        col += uAccent * uChorus * mix(0.08, 0.03, uLight) * exp(-dot(d0, d0) * 2.0);
    }

    vec2 v = uv - 0.5;
    col *= 1.0 - dot(v, v) * mix(0.62, 0.18, uLight);
    outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

    const GLYPH_VERT = `#version 300 es
precision highp float;
uniform vec4 uA[${MAX_GLYPHS}];
uniform vec4 uB[${MAX_GLYPHS}];
uniform int uCount;
uniform float uSplit;
uniform float uCrackX;
uniform vec2 uRes;
out vec2 vTex;
out vec3 vInfo;
out float vBlur;
out vec2 vLocal;
out vec2 vScreen;
void main() {
    int verts = uSplit > 0.0 ? 12 : 6;
    int g = gl_VertexID / verts;
    int k = gl_VertexID % 6;
    if (g >= uCount || uB[g].y <= 0.001) {
        gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
        vTex = vec2(0.0); vInfo = vec3(0.0); vBlur = 0.0; vLocal = vec2(0.0); vScreen = vec2(0.0);
        return;
    }
    vec2 corner = vec2(k == 1 || k == 2 || k == 4 ? 1.0 : 0.0, k == 2 || k == 4 || k == 5 ? 1.0 : 0.0);
    vec4 a = uA[g];
    vec4 b = uB[g];
    if (uSplit > 0.0) {
        // 四个三角形共用偏心裂点：UV 与几何取相同顶点，裂前恰好拼回原字。
        int piece = (gl_VertexID % 12) / 3;
        int vertex = gl_VertexID % 3;
        int edge = (piece + (vertex == 2 ? 1 : 0)) % 4;
        float cellId = floor(b.x);
        vec2 joint = 0.22 + 0.56 * fract(sin(vec2(1.73, 3.19) * (cellId + 1.4)) * 4327.1);
        corner = vertex == 0 ? joint : vec2(float(edge == 1 || edge == 2), float(edge >= 2));
        float seed = fract(sin(cellId * 17.31 + float(piece) * 4.17 + 0.8) * 4375.13);
        float x = a.x - 0.5 * uRes.x / uRes.y;
        float delay = abs(x - uCrackX) * 0.58 + seed * 0.19;
        float age = max(0.0, uSplit - delay);
        a.xy += vec2((seed - 0.5) * 0.13 * age, -0.60 * age * age - 0.045 * age);
        a.w += (seed - 0.5) * age * 2.4;
    }
    vec2 local = (corner - 0.5) * a.z * 1.32;
    float c = cos(a.w), s = sin(a.w);
    vec2 pos = a.xy + vec2(local.x * c - local.y * s, local.x * s + local.y * c);
    float aspect = uRes.x / uRes.y;
    vec2 ndc = vec2(pos.x / aspect * 2.0 - 1.0, pos.y * 2.0 - 1.0);
    gl_Position = vec4(ndc, 0.0, 1.0);
    float cell = floor(b.x);
    vBlur = fract(b.x) / 0.9;
    vec2 cellXY = vec2(mod(cell, ${GRID}.0), floor(cell / ${GRID}.0));
    vec2 inCell = vec2(corner.x, 1.0 - corner.y);
    vTex = (cellXY + inCell) / ${GRID}.0;
    vInfo = b.yzw;
    vLocal = corner - 0.5;
    vScreen = ndc;
}`;

    const GLYPH_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uAtlas;
uniform vec3 uInk;
uniform vec3 uAccent;
uniform float uWaiting;
uniform float uChorusLine;
uniform float uHalo;
uniform float uChroma;
uniform float uTime;
in vec2 vTex;
in vec3 vInfo;
in float vBlur;
in vec2 vLocal;
in vec2 vScreen;
out vec4 outColor;
void main() {
    float alpha = vInfo.x;
    float singing = min(vInfo.y, 1.0);
    float flash = max(vInfo.y - 1.0, 0.0);
    float sung = vInfo.z;
    float lod = vBlur * 1.9;
    float m = textureLod(uAtlas, vTex, lod).r * (1.0 + vBlur * 0.24);
    if (m <= 0.001 && singing <= 0.001) discard;

    float chromaAmt = uChroma * (singing * 0.35 + flash * 0.75) * (0.3 + uChorusLine * 0.7);
    float mR = m;
    float mB = m;
    if (chromaAmt > 0.0002) {
        vec2 shift = vec2(chromaAmt / ${GRID}.0, 0.0);
        float edgeSafe = smoothstep(0.5, 0.34, max(abs(vLocal.x), abs(vLocal.y)));
        mR = mix(m, textureLod(uAtlas, vTex + shift, lod).r, edgeSafe);
        mB = mix(m, textureLod(uAtlas, vTex - shift, lod).r, edgeSafe);
    }

    float halo = 0.0;
    float wide = 0.0;
    if (singing > 0.001) {
        float fall = smoothstep(0.5, 0.30, max(abs(vLocal.x), abs(vLocal.y)));
        halo = textureLod(uAtlas, vTex, 3.0).r * fall * uHalo;
        if (uChorusLine > 0.01) wide = textureLod(uAtlas, vTex, 4.3).r * uChorusLine * fall * uHalo;
    }

    float sheen = singing * smoothstep(0.35, 0.0, abs(vLocal.x * 1.4 - vLocal.y * 0.8 - sin(uTime * 2.6 + vScreen.x * 2.0) * 0.26)) * 0.28;
    vec3 coolTint = mix(vec3(0.56, 0.82, 1.0), uInk, 0.38);
    vec3 baseCol = mix(uInk, uAccent, singing);
    float body = m * mix(uWaiting, 1.0, max(sung, singing));
    float a = clamp(body + halo * singing * (0.62 + flash * 0.95) + wide * singing * 0.55, 0.0, 1.0) * alpha;

    vec3 c = mix(baseCol, uAccent, (1.0 - step(0.02, m)) * singing);
    c += (uAccent * max(mR - m, 0.0) + coolTint * max(mB - m, 0.0)) * 1.0;
    c = mix(c, uInk, clamp(m * singing * (0.40 * uChorusLine + flash * 0.62 + sheen), 0.0, 0.78));
    outColor = vec4(c * a, a);
}`;

    const createGl = (canvas) => {
        const gl = canvas.getContext('webgl2', {
            alpha: false, antialias: false, depth: false, stencil: false,
            premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: 'default'
        });
        if (!gl) return null;
        gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        const texture = () => {
            const t = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, t);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            return t;
        };
        const slots = Array.from({ length: 4 }, () => ({ atlas: texture(), key: null, used: 0, line: null }));
        return {
            gl,
            field: Utils.compileProgram(gl, FIELD_VERT, FIELD_FRAG, 'orbit:field'),
            glyph: Utils.compileProgram(gl, GLYPH_VERT, GLYPH_FRAG, 'orbit:glyph'),
            vao: gl.createVertexArray(),
            slots,
            scene: Utils.createTarget(gl),
            over: Utils.createTarget(gl),
            bloom: Utils.createBloom(gl, { label: 'orbit' })
        };
    };

    /* ───────────────────────── 舞台管理器 ───────────────────────── */

    const createManager = (container, services) => {
        const mode = Utils.makeModeBase('orbit', '回环', container, services);
        const canvas = createElement('canvas', 'orbit-canvas');

        const rails = createElement('div', 'orbit-rails');
        const railL = createElement('div', 'orbit-rail orbit-rail-left');
        const railR = createElement('div', 'orbit-rail orbit-rail-right');
        railL.append(createElement('div', 'orbit-rail-next'), createElement('div', 'orbit-rail-car'));
        railR.append(createElement('div', 'orbit-rail-next'), createElement('div', 'orbit-rail-car'));
        rails.append(railL, railR);

        const telemetry = createElement('div', 'orbit-telemetry');
        const telemetryPhase = createElement('span', 'orbit-telemetry-phase');
        const telemetryAlt = createElement('span', 'orbit-telemetry-alt');
        telemetry.append(telemetryPhase, telemetryAlt);

        const kicker = createElement('div', 'orbit-kicker', '回环');
        const translation = createElement('div', 'stage-translation orbit-translation');
        const notice = createElement('div', 'orbit-notice');
        notice.hidden = true;
        mode.root.append(canvas, rails, telemetry, kicker, translation, notice);

        const atlas = document.createElement('canvas');
        atlas.width = CELL * GRID;
        atlas.height = CELL * GRID;

        let glState = null;
        try { glState = createGl(canvas); } catch (error) { console.error(error); }
        if (!glState) {
            notice.hidden = false;
            notice.textContent = '这台电脑的显卡不支持 WebGL2，回环画不出来，请换一个舞台';
        }
        const reducedMotion = global.matchMedia?.('(prefers-reduced-motion: reduce)');
        const still = Utils.createStillGate();
        const bufA = new Float32Array(MAX_GLYPHS * 4);
        const bufB = new Float32Array(MAX_GLYPHS * 4);
        const prevBufA = new Float32Array(MAX_GLYPHS * 4);
        const prevBufB = new Float32Array(MAX_GLYPHS * 4);
        const nextBufA = new Float32Array(MAX_GLYPHS * 4);
        const nextBufB = new Float32Array(MAX_GLYPHS * 4);
        const arcTable = new Float32Array(TABLE + 1);
        const nextArcTable = new Float32Array(TABLE + 1);

        let sung = [];
        let sungFor = null;
        let paused = false;
        let low = [1, 1];
        let latestFrame = null;
        let lastDraw = -Infinity;
        let colours = null;
        let caption = '';
        let lastPhaseText = '';
        let lastAltText = '';
        let lastTranslation = '';
        let lostContext = false;
        let idleHandle = 0;
        let glow = 0;
        let chorus = 0;
        let travel = 0;
        let speedSmoothed = 0.16;
        let lastTime = NaN;
        let lastOnsets = -1;
        let beatTime = -Infinity;
        let chorusFor = null;
        let chorusKeys = new Set();
        const stats = { builds: 0, buildMs: 0, draws: 0, index: -2, glyphs: 0 };

        const settings = () => {
            const tuning = mode.config.modes?.orbit || {};
            return {
                fontScale: clamp(tuning.fontScale ?? 1, 0.65, 1.5),
                tilt: clamp(tuning.tilt ?? 0.3, 0.15, 0.6),
                roll: clamp(tuning.roll ?? -12, -30, 30),
                axisLine: tuning.axisLine !== false,
                nebula: clamp(tuning.nebula ?? 1, 0, 2),
                waitingOpacity: clamp(tuning.waitingOpacity ?? 0.3, 0, 1),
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
            const bg = hexRgb(p.background, light ? [0.95, 0.94, 0.9] : [0.06, 0.08, 0.11]);
            colours = {
                light,
                field: light ? mixRgb(bg, [0.95, 0.96, 0.98], 0.32) : mixRgb(bg, [0.025, 0.03, 0.05], 0.62),
                ink: hexRgb(p.ink, light ? [0.09, 0.11, 0.14] : [0.95, 0.95, 0.92]),
                accent: hexRgb(p.accent, [0.95, 0.68, 0.12])
            };
            mode.root.style.setProperty('--orbit-field', `rgb(${colours.field.map(v => Math.round(v * 255)).join(',')})`);
            mode.root.style.setProperty('--orbit-accent', `rgb(${colours.accent.map(v => Math.round(v * 255)).join(',')})`);
        };

        const resize = () => {
            const w = Math.max(1, mode.root.clientWidth || global.innerWidth || 1);
            const h = Math.max(1, mode.root.clientHeight || global.innerHeight || 1);
            const quality = mode.config.quality || 'standard';
            const size = Utils.sharpSizes(w, h, PIXELS[quality] || PIXELS.standard, RATIO[quality] || 2);
            low = [size.lw, size.lh];
            if (canvas.width !== size.nw || canvas.height !== size.nh) { canvas.width = size.nw; canvas.height = size.nh; still.invalidate(); }
        };

        const ensureLines = (frame) => {
            if (sungFor === frame.lines) return;
            sung = sungLines(frame.lines);
            sungFor = frame.lines;
            glState?.slots.forEach((slot) => { slot.key = null; });
            Utils.loadLyricFont(frame.lines, [700], () => { if (mode.destroyed) return; glState?.slots.forEach((slot) => { slot.key = null; }); redraw(); }, frame.track?.title || '');
        };

        let cachedFamily = '';
        const family = () => {
            if (!cachedFamily) cachedFamily = global.getComputedStyle?.(mode.root).fontFamily || 'system-ui, sans-serif';
            return cachedFamily;
        };

        const slotFor = (index, build = true) => {
            if (!glState) return null;
            const key = `${index}|${sung.length}`;
            const hit = glState.slots.find(slot => slot.key === key);
            if (hit) { hit.used = performance.now(); return hit; }
            if (!build) return null;
            const started = performance.now();
            let glyphs;
            if (index >= 0 && index < sung.length) {
                glyphs = buildGlyphTimeline(sung[index]).map(g => ({ text: g.text, start: g.startTime, end: g.endTime }));
            } else {
                const title = String(latestFrame?.track?.title || '').replace(/\.(mp3|flac|wav|m4a|ogg)$/i, '');
                glyphs = Array.from(title).map((text, i) => ({ text, start: 0.4 + i * 0.08, end: 0.5 + i * 0.08 }));
            }
            const ctx = atlas.getContext('2d', { alpha: false });
            ctx.fillStyle = '#000';
            ctx.fillRect(0, 0, atlas.width, atlas.height);
            ctx.fillStyle = '#fff';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            const size = 88;
            ctx.font = `700 ${size}px ${family()}`;
            const items = [];
            glyphs.forEach((g) => {
                const width = ctx.measureText(g.text).width;
                if (!g.text.trim()) { if (items.length) items[items.length - 1].advance += width; return; }
                if (items.length >= Math.min(MAX_GLYPHS, GRID * GRID)) return;
                const cell = items.length;
                const cx = (cell % GRID) * CELL + CELL / 2;
                const cy = Math.floor(cell / GRID) * CELL + CELL / 2;
                ctx.fillText(g.text, cx, cy + size * 0.04);
                items.push({ cell, advance: Math.max(width, size * 0.42) + size * 0.12, start: g.start, end: g.end });
            });
            const layout = arcLayout(items.map(item => item.advance));
            const { gl } = glState;
            const busy = new Set([stats.index, stats.index - 1, stats.index + 1].map(i => `${i}|${sung.length}`));
            const slot = glState.slots.filter(sl => !busy.has(sl.key)).sort((a, b) => a.used - b.used)[0] || glState.slots[0];
            gl.bindTexture(gl.TEXTURE_2D, slot.atlas);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas);
            gl.generateMipmap(gl.TEXTURE_2D);
            slot.key = key;
            slot.used = performance.now();
            slot.line = { items, centres: layout.centres };
            stats.builds += 1;
            stats.buildMs = Math.round(performance.now() - started);
            return slot;
        };

        const cancelIdle = () => {
            if (!idleHandle) return;
            (global.cancelIdleCallback || global.clearTimeout)(idleHandle);
            idleHandle = 0;
        };

        const scheduleNext = (index) => {
            if (idleHandle || paused || !glState || index + 1 >= sung.length) return;
            const target = !slotFor(index + 1, false) ? index + 1 : (index + 2 < sung.length && !slotFor(index + 2, false) ? index + 2 : -1);
            if (target < 0) return;
            const run = () => { idleHandle = 0; if (!mode.destroyed && !paused && !lostContext) slotFor(target, true); };
            idleHandle = global.requestIdleCallback ? global.requestIdleCallback(run, { timeout: 600 }) : global.setTimeout(run, 100);
        };

        const placePool = Array.from({ length: MAX_GLYPHS }, () => ({
            z: 0, a0: 0, a1: 0, a2: 0, a3: 0, b0: 0, b1: 0, b2: 0, b3: 0
        }));
        const placeList = [];
        const sortByZDesc = (p, q) => q.z - p.z;
        let lastArcA = -1, lastArcB = -1, lastPerimeter = 0;
        let lastNextA = -1, lastNextB = -1, lastNextPerimeter = 0;

        const place = (line, t, geo, fade, from, role, chorusAmt = 0, outA = bufA, outB = bufB) => {
            const { items, centres } = line;
            const itemCount = items.length;
            const isDepart = role === 'depart';
            const isApproach = role === 'approach';
            const ap = isApproach ? clamp(geo.approachP ?? 0, 0, 1) : 1;

            // 接近末段精确收敛到 g = 0、restAngle = 0，保证交接帧字符位置零跳变
            const g = isDepart ? itemCount : (isApproach ? -0.32 * (1 - ap) : singingPosition(items, t));
            const turn = arcAt(centres, g - 0.5);
            const span = itemCount ? centres[itemCount - 1] - centres[0] + items[0].advance : 1;
            const baseUnit = geo.size * 1.06 / 88;
            const unit = Math.min(baseUnit, geo.perimeter * SPAN / span);
            const shrink = unit / baseUnit;

            const departP = isDepart ? clamp(geo.departP ?? (1 - fade), 0, 1) : 0;
            const outScale = geo.ringScale ?? (isDepart ? (1 + departP * 0.22) : 1);
            const restAngle = isDepart ? -0.22 * departP : (isApproach ? 0.14 * Math.pow(1 - ap, 1.6) : 0);
            const axisSin = Math.sin(geo.roll);
            const axisCos = Math.cos(geo.roll);
            const shaftShift = geo.shaftOffset || 0;
            const shiftX = -axisSin * shaftShift;
            const shiftY = axisCos * shaftShift;

            const staggerScale = chorusAmt * geo.size * shrink * (0.055 + geo.power * 0.11);
            const sizeShrink = geo.size * shrink;
            const limit = Math.min(itemCount, MAX_GLYPHS);

            // 预告歌词「逐字填装」进度：空间站刚在远方浮现时不填字，随着靠近沿环轨逐字入位锁定
            const stageP = isApproach ? clamp((ap - 0.18) / 0.72, 0, 1) : 1;
            const loadHead = stageP * (limit + 1.35);

            placeList.length = 0;
            for (let i = 0; i < limit; i += 1) {
                const item = items[i];
                let charLoad = 1;
                let loadGlint = 0;
                let loadLift = 0;
                if (isApproach) {
                    charLoad = smooth(i - 0.15, i + 1.2, loadHead);
                    if (charLoad <= 0.004) continue;
                    // 字符填装入轨瞬间的极克制微光与轻柔落位
                    loadGlint = Math.sin(charLoad * Math.PI) * 0.48 * (1 - smooth(0.88, 1.0, ap));
                    loadLift = (1 - charLoad) * sizeShrink * 0.34;
                }

                const theta = thetaAlong(geo.table, geo.perimeter, (centres[i] - turn) * unit) + restAngle;
                const pt = project(theta, geo.A, geo.B, geo.roll);
                const singing = (!isDepart && !isApproach) && t >= item.start - 0.05 && t < Math.max(item.end, item.start + 0.2) + 0.32
                    ? 1 - smooth(item.end, item.end + 0.32, t)
                    : 0;
                const sungAmount = isApproach ? 0 : (isDepart ? 1 : (t >= item.start ? 1 : 0));
                const charP = (t - item.start) / Math.max(0.05, item.end - item.start);
                const flash = (!isDepart && !isApproach && !geo.still && charP >= 0 && charP < 0.42)
                    ? Math.pow(1 - charP / 0.42, 2) * 0.72
                    : 0;

                const zeroG = geo.still ? 0 : Math.sin(t * 1.45 + i * 0.85) * sizeShrink * 0.055 * (1 - singing * 0.85);
                const stagger = (isApproach ? zeroG * ap : staggerScale * pt.s * (i % 2 ? -1 : 1) + zeroG) + loadLift;

                const back = smooth(-0.2, 1, pt.z);
                const extraBlur = isDepart
                    ? departP * 0.56
                    : (isApproach ? (1 - charLoad) * 0.55 + (1 - ap) * 0.32 : 0);
                const alpha = fade * charLoad * (1 - back * 0.72);

                let rot = Math.atan2(Math.cos(theta) * geo.B, -Math.sin(theta) * geo.A) + geo.roll;
                while (rot > Math.PI / 2) rot -= Math.PI;
                while (rot < -Math.PI / 2) rot += Math.PI;
                rot = clamp(rot, -0.26, 0.26);

                const entry = placePool[i];
                entry.z = pt.z;
                entry.a0 = geo.cx + pt.x * outScale + shiftX;
                entry.a1 = geo.cy + pt.y * outScale + shiftY + stagger;
                entry.a2 = sizeShrink * pt.s
                    * (1 + singing * 0.14 + flash * 0.06)
                    * (isDepart ? 1 + departP * 0.08 : (isApproach ? 0.90 + 0.10 * charLoad : 1));
                entry.a3 = rot;
                entry.b0 = item.cell + clamp(Math.max(back, extraBlur), 0, 1) * 0.9;
                entry.b1 = alpha;
                entry.b2 = isApproach ? loadGlint : (singing + flash * singing);
                entry.b3 = sungAmount;
                placeList.push(entry);
            }
            placeList.sort(sortByZDesc);
            let n = 0;
            for (let i = 0; i < placeList.length; i += 1) {
                const k = from + n;
                if (k >= MAX_GLYPHS) break;
                const entry = placeList[i];
                const o = k * 4;
                outA[o] = entry.a0; outA[o + 1] = entry.a1; outA[o + 2] = entry.a2; outA[o + 3] = entry.a3;
                outB[o] = entry.b0; outB[o + 1] = entry.b1; outB[o + 2] = entry.b2; outB[o + 3] = entry.b3;
                n += 1;
            }
            return n;
        };

        const drawGlyphs = (slot, count, chorusLine = 0, waitingOpacity = 0.3, chroma = 0, t = 0, aBuf = bufA, bBuf = bufB, split = 0, crackX = 0) => {
            if (!count) return;
            const { gl, glyph } = glState;
            const u = glyph.uniforms;
            gl.useProgram(glyph.program);
            gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, slot.atlas); gl.uniform1i(u.uAtlas, 0);
            gl.uniform4fv(u.uA, aBuf);
            gl.uniform4fv(u.uB, bBuf);
            gl.uniform1i(u.uCount, count);
            gl.uniform2f(u.uRes, canvas.width, canvas.height);
            gl.uniform3fv(u.uInk, colours.ink);
            gl.uniform3fv(u.uAccent, colours.accent);
            gl.uniform1f(u.uWaiting, waitingOpacity);
            gl.uniform1f(u.uChorusLine, chorusLine);
            gl.uniform1f(u.uHalo, colours.light || !BLOOM ? 1 : 0.38);
            gl.uniform1f(u.uChroma, chroma);
            gl.uniform1f(u.uTime, t);
            gl.uniform1f(u.uSplit, split);
            gl.uniform1f(u.uCrackX, crackX);
            gl.drawArrays(gl.TRIANGLES, 0, count * (split > 0 ? 12 : 6));
        };

        const songProgress = (frame, index) => {
            const dur = frame.duration || frame.track?.duration || 0;
            if (dur > 1) return clamp(frame.playbackTime / dur, 0, 1);
            if (sung.length > 1 && index >= 0) return clamp(index / (sung.length - 1), 0, 1);
            return 0;
        };

        const transitionTiming = (t, index) => {
            const startedAt = index >= 0 ? sung[index].startTime : 0;
            const since = t - startedAt;
            const nextLine = index + 1 < sung.length ? sung[index + 1] : null;
            const untilNext = nextLine ? nextLine.startTime - t : Infinity;
            const curDur = nextLine && index >= 0 ? Math.max(0.65, nextLine.startTime - startedAt) : LEAD_IN + 1.0;
            const effLeadIn = Math.min(LEAD_IN, Math.max(0.75, curDur * 0.78));
            const effFade = Math.min(FADE, Math.max(0.45, curDur * 0.62));
            const nextReady = Boolean(nextLine && untilNext > 0 && untilNext < effLeadIn);
            const ap = nextReady ? clamp(1 - untilNext / effLeadIn, 0, 1) : 0;
            return { startedAt, since, nextLine, untilNext, effLeadIn, effFade, nextReady, ap };
        };

        const draw = (frame, s = settings()) => {
            if (!glState || lostContext) return;
            const { gl, field, vao } = glState;
            const t = frame.playbackTime;
            const index = lineIndexAt(sung, t);
            const slot = slotFor(index, true);
            if (!slot) return;
            stats.index = index;

            const { since, untilNext, effFade, nextReady, ap } = transitionTiming(t, index);
            const prev = index > 0 && since >= 0 && since < effFade ? slotFor(index - 1, false) : null;
            const nextSlot = nextReady ? slotFor(index + 1, true) : null;

            const audio = frame.audio || {};
            const bass = clamp((audio.bass || 0) * s.audioReactivity, 0, 1.5);
            const energy = clamp(((audio.energy || 0) - 0.50) * 2.2 * s.audioReactivity, 0, 1);
            glow = frame.isPlaying ? Math.max(bass, glow * 0.88) : glow * 0.92;
            chorus += (energy - chorus) * 0.06;

            if (Number.isFinite(audio.onsets) && audio.onsets !== lastOnsets) {
                if (lastOnsets >= 0 && frame.isPlaying) beatTime = t;
                lastOnsets = audio.onsets;
            }
            const beat = !s.reducedMotion && t >= beatTime ? Math.exp(-(t - beatTime) * 4.0) * Math.min(1, s.audioReactivity) : 0;

            if (frame.lines !== chorusFor) { chorusFor = frame.lines; chorusKeys = chorusSet(frame.lines); }
            const isChorus = (line) => Boolean(line && (line.isChorus || chorusKeys.has(normLine(line))));
            const chorusNow = index >= 0 && isChorus(sung[index]) ? smooth(0, 0.6, since) : 0;
            const chorusPrev = index > 0 && isChorus(sung[index - 1]) ? 1 : 0;
            const change = index >= 0 ? Math.exp(-since * 1.8) : 0;

            // 零重力丝滑交会：坐标、缩放与全息→金属实体化与下一站严格首尾衔接
            const curDockOffset = !s.reducedMotion && index >= 0 && since >= 0 && since < 1.5
                ? Math.exp(-since * 3.6) * HANDOVER_Y
                : 0;
            const curScale = !s.reducedMotion && index >= 0 && since >= 0 && since < 1.5
                ? 1.0 - Math.exp(-since * 3.8) * (1.0 - HANDOVER_SCALE)
                : 1.0;
            const curMat = !s.reducedMotion && index > 0 && since >= 0
                ? smooth(0.0, 0.38, since)
                : 1.0;

            // 柔和的合拢呼吸光晕 + 对称相位锁定扫描弧
            const dockGlow = !s.reducedMotion && index >= 0 && since >= 0 && since < 1.4
                ? smooth(0, 0.22, since) * (1 - smooth(0.22, 1.4, since))
                : 0;
            const lockPhase = !s.reducedMotion && index >= 0 && since >= 0 && since < 0.95
                ? smooth(0.0, 0.92, since)
                : 0;
            const lockVis = !s.reducedMotion && index >= 0 && since >= 0 && since < 0.95
                ? smooth(0.0, 0.14, since) * (1 - smooth(0.55, 0.95, since))
                : 0;

            const progress = songProgress(frame, index);
            const dt = Number.isFinite(lastTime) ? clamp(t - lastTime, 0, 0.12) : 0;
            lastTime = t;

            // 符合太空电梯体感的加减速曲线：换句前缓缓提速奔赴下一站，对接点平稳微重力制动
            const approachBoost = nextReady
                ? Math.pow(smooth(0.20, 0.88, ap), 1.35) * (1 - smooth(0.88, 1.0, ap))
                : 0;
            const dockBrake = index >= 0 && since >= 0 && since < 0.9
                ? Math.exp(-since * 3.4) * 0.22
                : 0;
            const targetSpeed = s.reducedMotion
                ? 0
                : clamp(0.15 + chorus * 0.20 + chorusNow * 0.08 + approachBoost * 0.34 + dockBrake * 0.12, 0.12, 0.68);
            speedSmoothed += (targetSpeed - speedSmoothed) * 0.08;
            if (frame.isPlaying && !s.reducedMotion) {
                travel += dt * (0.42 + speedSmoothed * 1.15);
            } else if (s.reducedMotion) {
                travel = progress * 2.5;
            }

            // 上一座空间站：从 y = 0.0、scale = 1.0 精确接棒，保留 0.32s 金属高光余韵后退回线框柔缓下沉
            let prevStY = -0.6, prevStScale = 1.22, prevStAlpha = 0, prevMetal = 0, dp = 0;
            const prevArch = stationArch(Math.max(0, index - 1));
            if (index > 0 && since >= 0 && since < effFade) {
                dp = clamp(since / effFade, 0, 1);
                const ease = dp * dp * (3 - 2 * dp);
                prevStY = s.reducedMotion ? 0 : -0.052 * smooth(0, 0.32, dp) - 0.12 * ease;
                prevStScale = s.reducedMotion ? 1 : 1 + ease * 0.09;
                prevStAlpha = 0.84 * (1 - smooth(0.62, 1, dp));
                prevMetal = 1 - smooth(0.0, 0.34, since);
            }

            // 下一座空间站：初始极低透明度自深空悄然浮现，单调加速显影并在 ap=1 精确对齐 HANDOVER_Y / HANDOVER_SCALE
            let nextStY = 0.44, nextStScale = 0.46, nextStAlpha = 0;
            const nextArch = stationArch(Math.max(0, index + 1));
            if (nextReady) {
                const ease = ap * ap * (3 - 2 * ap);
                nextStY = 0.44 - ease * (0.44 - HANDOVER_Y);
                nextStScale = 0.46 + ease * (HANDOVER_SCALE - 0.46);
                nextStAlpha = Math.pow(smooth(0.02, 0.98, ap), 2.2) * 0.92;
            }

            const aspect = canvas.width / canvas.height;
            const camBreath = s.reducedMotion ? 0 : Math.sin(t * 0.32) * 0.012 + chorus * 0.022;
            const camRollDyn = s.reducedMotion ? 0 : Math.sin(t * 0.22) * 1.8;
            const rollRad = (s.roll + camRollDyn) * Math.PI / 180;
            const tiltDyn = clamp(s.tilt + (s.reducedMotion ? 0 : chorus * 0.032 + Math.cos(t * 0.28) * 0.010), 0.14, 0.65);

            const baseA = Math.min(0.62 * aspect, 0.78) * (0.62 + camBreath);
            const baseB = baseA * tiltDyn;
            const curA = baseA * curScale;
            const curB = baseB * curScale * perspFlatForY(curDockOffset);
            if (Math.abs(curA - lastArcA) > 1e-4 || Math.abs(curB - lastArcB) > 1e-4) {
                lastArcA = curA;
                lastArcB = curB;
                lastPerimeter = ellipseTable(curA, curB, arcTable);
            }
            // 攀升提速时的极克制微重力惯性沉降
            const inertiaY = s.reducedMotion ? 0 : -approachBoost * 0.0055;
            const cyDyn = 0.525 + inertiaY + (s.reducedMotion ? 0 : Math.sin(t * 0.42) * 0.005);
            const baseSize = 0.061 * s.fontScale * (1 + camBreath * 0.35);
            const geo = {
                cx: aspect / 2,
                cy: cyDyn,
                A: curA,
                B: curB,
                roll: rollRad,
                size: baseSize * curScale,
                table: arcTable,
                perimeter: lastPerimeter,
                power: s.reducedMotion ? 0 : clamp(bass, 0, 1),
                still: s.reducedMotion,
                shaftOffset: curDockOffset
            };

            const activeItems = slot.line?.items || [];
            const activeFocus = activeItems.some(it => t >= it.start - 0.05 && t < Math.max(it.end, it.start + 0.2) + 0.25) ? 1 : 0;

            const { scene, over, bloom } = glState;
            scene.bind(low[0], low[1]);
            gl.bindVertexArray(vao);
            gl.disable(gl.BLEND);
            const u = field.uniforms;
            gl.useProgram(field.program);
            Utils.bindNoise(gl, u.uNoise, 1);
            gl.uniform2f(u.uRes, low[0], low[1]);
            gl.uniform2f(u.uCentre, geo.cx, geo.cy);
            gl.uniform2f(u.uAxes, baseA, baseB);
            gl.uniform1f(u.uRoll, geo.roll);
            gl.uniform1f(u.uSpin, s.reducedMotion ? 0 : t * 0.12 + 0.65 * (Math.max(index, 0) + 1 - change));
            gl.uniform1f(u.uChange, s.reducedMotion ? 0 : change);
            gl.uniform1f(u.uAxis, s.axisLine ? 1 : 0);
            gl.uniform1f(u.uGlow, glow);
            gl.uniform1f(u.uBeat, beat);
            gl.uniform1f(u.uChorus, s.reducedMotion ? 0 : Math.max(chorus, chorusNow * 0.5));
            gl.uniform1f(u.uTime, s.reducedMotion ? 0 : t);
            gl.uniform1f(u.uNebula, s.nebula);
            gl.uniform1f(u.uLight, colours.light ? 1 : 0);
            gl.uniform3fv(u.uField, colours.field);
            gl.uniform3fv(u.uInk, colours.ink);
            gl.uniform3fv(u.uAccent, colours.accent);
            gl.uniform1f(u.uTravel, travel);
            gl.uniform1f(u.uSpeed, s.reducedMotion ? 0 : clamp(speedSmoothed, 0, 1.0));
            gl.uniform1f(u.uProgress, progress);
            gl.uniform1f(u.uFocus, activeFocus);
            gl.uniform1f(u.uStationId, stationArch(Math.max(0, index)));
            gl.uniform1f(u.uCurOffset, curDockOffset);
            gl.uniform1f(u.uCurScale, curScale);
            gl.uniform1f(u.uCurMat, curMat);
            gl.uniform1f(u.uDockGlow, dockGlow);
            gl.uniform2f(u.uLockSweep, lockPhase, lockVis);
            gl.uniform4f(u.uPrevStation, prevArch, prevStY, prevStScale, s.reducedMotion ? 0 : prevStAlpha);
            const split = s.reducedMotion ? 0 : clamp((dp - 0.30) / 0.70, 0, 1);
            gl.uniform1f(u.uBreak, split);
            gl.uniform1f(u.uPrevMetal, s.reducedMotion ? 0 : prevMetal);
            gl.uniform4f(u.uNextStation, nextArch, nextStY, nextStScale, s.reducedMotion ? 0 : nextStAlpha);
            const grainStep = s.reducedMotion ? 0 : Math.floor(t * 6) % 64;
            gl.drawArrays(gl.TRIANGLES, 0, 3);

            // 1) 下一座空间站上的「逐字填装」预告歌词（随接近显影并在交接帧无缝接管为主歌词）
            let nextCount = 0;
            if (nextSlot?.line && nextReady && !s.reducedMotion) {
                const nA = baseA * nextStScale;
                const nB = baseB * nextStScale * perspFlatForY(nextStY);
                if (Math.abs(nA - lastNextA) > 1e-4 || Math.abs(nB - lastNextB) > 1e-4) {
                    lastNextA = nA;
                    lastNextB = nB;
                    lastNextPerimeter = ellipseTable(nA, nB, nextArcTable);
                }
                const nextGeo = {
                    ...geo,
                    A: nA,
                    B: nB,
                    size: baseSize * nextStScale,
                    table: nextArcTable,
                    perimeter: lastNextPerimeter,
                    shaftOffset: nextStY,
                    approachP: ap
                };
                // 随接近进度由极淡渐升至 1.0（配合 waitingOpacity，交接瞬间与主歌词零亮度差）
                const nextLyricFade = Math.pow(smooth(0.16, 0.96, ap), 1.35);
                nextCount = place(nextSlot.line, t, nextGeo, nextLyricFade, 0, 'approach', 0, nextBufA, nextBufB);
            }

            // 2) 上一座空间站上的离泊歌词（随 uPrevStation 柔缓下沉散焦淡出）
            const hasPrev = Boolean(prev?.line && prevStAlpha > 0.01);
            const prevGeo = {
                ...geo,
                A: baseA,
                B: baseB * perspFlatForY(prevStY),
                size: baseSize,
                shaftOffset: prevStY,
                ringScale: prevStScale,
                departP: dp
            };
            const prevCount = hasPrev
                ? place(prev.line, t, prevGeo, s.reducedMotion ? 1 - smooth(0, 1, dp) : 1 - smooth(0.58, 1, dp), 0, 'depart', s.reducedMotion ? 0 : chorusPrev, prevBufA, prevBufB)
                : 0;

            // 3) 当前对接空间站的主唱歌词（非首句时由预告歌词无缝接棒，零重新淡入闪烁）
            const fadeIn = index > 0
                ? (s.reducedMotion ? smooth(0, 0.35, since) : 1.0)
                : (index === 0 ? smooth(-0.08, 0.42, since) : smooth(0, 0.8, t));
            const curCount = place(slot.line, t, geo, fadeIn, 0, 'active', s.reducedMotion ? 0 : chorusNow, bufA, bufB);
            stats.glyphs = curCount;

            const chromaStrength = s.reducedMotion ? 0 : (0.032 + chorusNow * 0.048 + beat * 0.025);
            const drawText = () => {
                gl.bindVertexArray(vao);
                gl.enable(gl.BLEND);
                gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
                if (nextCount > 0) drawGlyphs(nextSlot, nextCount, 0, s.waitingOpacity, 0, t, nextBufA, nextBufB);
                if (hasPrev && prevCount > 0) drawGlyphs(prev, prevCount, chorusPrev, s.waitingOpacity, chromaStrength * 0.5, t, prevBufA, prevBufB, split, baseA * Math.sin(prevArch * 2.4 + 0.7) * 0.72);
                drawGlyphs(slot, curCount, chorusNow, s.waitingOpacity, chromaStrength, t, bufA, bufB);
                gl.disable(gl.BLEND);
            };

            const strength = colours.light ? 0 : BLOOM * (1 + glow * 0.45 + chorusNow * 0.55);
            let bloomTex = null;
            if (strength > 0) {
                over.bind(Math.max(1, low[0] >> 2), Math.max(1, low[1] >> 2));
                gl.clearColor(0, 0, 0, 0);
                gl.clear(gl.COLOR_BUFFER_BIT);
                drawText();
                bloomTex = bloom.run(scene, over, KNEE, 2);
            }
            bloom.present(scene, bloomTex, canvas.width, canvas.height, { bloom: strength, grain: s.grain, grainStep });
            drawText();

            mode.root.style.setProperty('--orbit-progress', progress.toFixed(4));
            mode.root.style.setProperty('--orbit-energy', clamp(glow * 0.5 + chorus * 0.45, 0, 1).toFixed(3));
            mode.root.style.setProperty('--orbit-approach', (s.reducedMotion ? 0 : ap).toFixed(3));
            mode.root.style.setProperty('--orbit-dock', (s.reducedMotion ? 0 : dockGlow).toFixed(3));

            stats.draws += 1;
            scheduleNext(index);
        };

        const updateOverlay = (frame, s = settings()) => {
            const next = `回环 · ${Utils.lineCounter(frame)}`;
            if (next !== caption) { caption = next; kicker.textContent = next; }

            const idx = lineIndexAt(sung, frame.playbackTime);
            const prog = songProgress(frame, idx);
            const info = altitudeInfo(prog);
            const { since, nextReady, ap } = transitionTiming(frame.playbackTime, idx);
            const stNum = String(Math.max(0, idx) + 1).padStart(2, '0');
            const stName = STATION_TYPES[stationArch(Math.max(0, idx))];
            const phaseStr = since >= 0 && since < 0.85
                ? `LOCKED STA-${stNum} · ${stName}`
                : `STA-${stNum} · ${stName}`;
            if (phaseStr !== lastPhaseText) {
                lastPhaseText = phaseStr;
                telemetryPhase.textContent = phaseStr;
            }

            let altStr;
            if (since >= 0 && since < 0.85) {
                altStr = `DIST 0000 M · RENDEZVOUS`;
            } else if (nextReady && ap > 0.08) {
                const meters = Math.max(0, Math.round((1 - ap) * 680));
                altStr = `DIST ${String(meters).padStart(4, '0')} M · APPROACH`;
            } else {
                altStr = `ALT ${String(info.km).padStart(4, '0')} KM · ORBITING`;
            }
            if (altStr !== lastAltText) {
                lastAltText = altStr;
                telemetryAlt.textContent = altStr;
            }

            const text = s.showTranslation ? resolveSupplementalText(frame.activeLine) : '';
            if (text !== lastTranslation) { lastTranslation = text; translation.textContent = text; translation.hidden = !text; }
        };

        mode.updateFrame = (frame) => {
            if (mode.destroyed || paused) return;
            frame = Utils.withPlainLyrics(frame);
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
        mode.resume = () => { paused = false; lastTime = NaN; mode.root.classList.remove('is-suspended'); redraw(); };
        mode.updateTheme = () => { cachedFamily = ''; readColours(); redraw(); };
        mode.getDebugSnapshot = () => ({
            initialized: Boolean(glState),
            ready: !glState || lostContext || stats.draws > 0 || Runtime.programsFailed(glState.gl),
            lines: sung.length,
            index: stats.index,
            glyphs: stats.glyphs,
            builds: stats.builds,
            buildMs: stats.buildMs,
            draws: stats.draws,
            buffer: `${canvas.width}x${canvas.height}`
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
                glState.slots.forEach((slot) => gl.deleteTexture(slot.atlas));
                gl.deleteProgram(glState.field.program);
                gl.deleteProgram(glState.glyph.program);
                glState.scene.dispose();
                glState.over.dispose();
                glState.bloom.dispose();
                gl.deleteVertexArray(glState.vao);
                Runtime.releaseWebGLContext(gl);
            }
            glState = null;
            atlas.width = atlas.height = 0;
        });

        resize();
        return mode;
    };

    global.MusicStageOrbitManager = Object.freeze({
        create: createManager,
        _test: Object.freeze({ arcLayout, singingPosition, arcAt, project, lineIndexAt, ellipseTable, thetaAlong, TABLE })
    });
})(window);