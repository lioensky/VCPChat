// Musicmodules/music-archive/prism-mirror-webgl.js
// 「晶簇水镜」（Prism Mirror）WebGL2 实时光学水镜、宣纸水彩底纹与棱镜焦散着色器引擎。
// - 100% 纯 GLSL 程序化渲染（零外部图片），自动兼容 WebGL2 / WebGL1，并内置轻量 2D 降级。
// - 渲染内容：
//   1) 真实手工宣纸/丝绸纤维底纹 + 柔和冰青/樱粉水彩晕染（深色切换为夜镜黑曜月光水墨）。
//   2) 晶簇下方实时流动的光学棱镜焦散（Voronoi 干涉波纹 + 冰青/樱粉/古金色散光斑）。
//   3) 最多 16 组并发的法线贴图光学折射涟漪（雨滴落水、鼠标划水、点击换页折射大波），
//      按真实水面高度场求导产生折射偏移、水波明暗高光脊与淡墨/绯红边缘散射。
// - 严格遵守性能与资源纪律：DPR 上限 1.5，窗口隐藏/舞台激活/降低动态立即停绘，销毁时释放全部 GL 资源。
(function (global) {
    'use strict';

    const MAX_RIPPLES = 16;
    // 远景画（冰峰、雾带、地平线 62%）：随脚本同目录的 prism-assets/，着色器里做镜像倒影与涟漪折射
    const SKY_DIR = (() => {
        try { return new URL('prism-assets/', global.document.currentScript.src).href; } catch (_) { return 'music-archive/prism-assets/'; }
    })();
    // 每张远景空天处的中位色：只把冰峰/星轨/月雨相对它的明暗叠进水镜底色，原有的晕染与焦散保持不变
    // horizon = 水镜，vault = 曲库（远处一排冰晶书架），orbit = 星环（星轨绕着左移后的晶簇），rain = 词卷（月下细雨）
    const SKY_BASE = {
        'horizon-dark': [0.075, 0.118, 0.176], 'horizon-light': [0.925, 0.914, 0.914],
        'orbit-dark': [0.035, 0.063, 0.129], 'orbit-light': [0.953, 0.906, 0.886],
        'rain-dark': [0.09, 0.11, 0.137], 'rain-light': [0.965, 0.945, 0.933],
        'vault-dark': [0.094, 0.122, 0.161], 'vault-light': [0.953, 0.933, 0.945]
    };
    const SKY_SCENE = { library: 'vault', playlists: 'orbit', lyrics: 'rain' };

    const VERT_SRC = `#version 300 es
precision highp float;
const vec2 POS[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
out vec2 vUv;
void main() {
    vec2 p = POS[gl_VertexID];
    vUv = p * 0.5 + 0.5;
    gl_Position = vec4(p, 0.0, 1.0);
}`;

    const FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform vec2 uRes;
uniform float uTime;
uniform float uLight;      // 1.0 = 宣纸象牙白浅色, 0.0 = 夜镜黑曜深色
uniform float uEnergy;     // 0..1 实时音频能量
uniform float uSubview;    // 0..1 子视图展开度（晶簇焦散跟随左移）
uniform vec2 uPointer;     // 归一化鼠标坐标 (0..1)
uniform float uFlow;       // 0..1 水流度：播放时流动，暂停时缓缓封冻
uniform float uWaterT;     // 只在水流动时前进的时间（暂停后水纹停在原地）
uniform sampler2D uSky;    // 远景画（左上为原点）
uniform sampler2D uSkyB;   // 切页时正在淡出的上一张
uniform vec2 uSkyOn;       // x = 当前张强度，y = 上一张强度
uniform vec3 uSkyBase;     // 当前张空天中位色
uniform vec3 uSkyBaseB;
uniform vec4 uRipples[${MAX_RIPPLES}];     // xy = pixel/uv pos (0..1), z = age(sec), w = maxRadius(norm)
uniform vec4 uRippleMeta[${MAX_RIPPLES}];  // x = duration, y = strength, z = kind(0=drop,1=pointer,2=wash), w = active

float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
}

float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
        mix(hash21(i + vec2(0.0, 0.0)), hash21(i + vec2(1.0, 0.0)), u.x),
        mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
        u.y
    );
}

float fbm(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
    for (int i = 0; i < 4; i++) {
        v += a * noise(p);
        p = rot * p * 2.02 + vec2(11.3, 7.1);
        a *= 0.5;
    }
    return v;
}

// 干涉焦散网格（柔和的棱镜折光水纹）
float causticPattern(vec2 p, float t) {
    vec2 q = p * 3.2;
    float a = sin(q.x + t * 0.45 + sin(q.y * 1.3 - t * 0.32));
    float b = sin(q.y * 1.15 - t * 0.38 + cos(q.x * 1.4 + t * 0.28));
    float c = sin((q.x + q.y) * 0.85 + t * 0.26);
    float ridge = 1.0 - abs(a + b * 0.7 + c * 0.5) * 0.48;
    return pow(clamp(ridge, 0.0, 1.0), 4.2);
}

void main() {
    float aspect = uRes.x / max(1.0, uRes.y);
    vec2 uv = vec2(vUv.x, 1.0 - vUv.y); // 左上为 (0,0)，和 DOM/Canvas 坐标一致
    vec2 p = vec2(uv.x * aspect, uv.y);

    // 1. 计算 16 组光学水波高度与法线梯度（真实水镜折射 + 淡墨/高光涟漪脊）
    vec2 refractOff = vec2(0.0);
    float ringInk = 0.0;
    float ringSpec = 0.0;
    float ringRuby = 0.0;
    float ringGold = 0.0;

    for (int i = 0; i < ${MAX_RIPPLES}; i++) {
        vec4 meta = uRippleMeta[i];
        if (meta.w < 0.5) continue;
        vec4 rp = uRipples[i];
        float prog = rp.z / max(0.001, meta.x);
        if (prog <= 0.0 || prog >= 1.0) continue;

        vec2 c = vec2(rp.x * aspect, rp.y);
        vec2 dVec = p - c;
        // 首页水面在透视里：落在水平线以下的雨点/指尖涟漪压成扁椭圆，越近越圆
        float lie = (1.0 - uSubview) * step(0.62, rp.y) * step(meta.z, 1.5);
        dVec.y *= mix(1.0, mix(3.4, 1.9, clamp((rp.y - 0.62) / 0.3, 0.0, 1.0)), lie);
        float dist = length(dVec);
        float ease = 1.0 - pow(1.0 - prog, 3.0);
        float fade = pow(1.0 - prog, 1.55) * meta.y;
        float rad = 0.006 + rp.w * ease;
        float kind = meta.z;

        // 主波环 + 紧随的次级余波环
        float isChime = step(2.5, kind);
        float isWash = step(1.5, kind) * (1.0 - isChime);
        float width = isChime > 0.5 ? 0.015 : (isWash > 0.5 ? 0.011 : 0.0065);
        float delta1 = dist - rad;
        float env1 = exp(-(delta1 * delta1) / (width * width));
        float wave1 = sin(delta1 * (isChime > 0.5 ? 175.0 : 210.0)) * env1 * fade;

        float rad2 = rad * 0.68;
        float delta2 = dist - rad2;
        float env2 = exp(-(delta2 * delta2) / ((width * 0.85) * (width * 0.85))) * smoothstep(0.06, 0.16, prog);
        float wave2 = sin(delta2 * 240.0) * env2 * fade * 0.52;

        vec2 dir = dist > 0.0001 ? (dVec / dist) : vec2(0.0);
        refractOff += dir * (wave1 + wave2) * (isChime > 0.5 ? 0.015 : (isWash > 0.5 ? 0.012 : 0.0065));

        // 精细锋利的双圈水波线（模拟墨色水镜与微光折射）
        float line1 = exp(-pow(delta1 / (isChime > 0.5 ? 0.0024 : (isWash > 0.5 ? 0.0019 : 0.00135)), 2.0)) * fade;
        float line2 = exp(-pow(delta2 / 0.00115, 2.0)) * fade * 0.52 * smoothstep(0.07, 0.15, prog);
        float crest = exp(-pow((delta1 + 0.0016) / 0.0016, 2.0)) * fade * 0.65;

        if (isChime > 0.5) {
            // 晶簇共鸣谐振大波：古金外波 + 绯红内波 + 冰青棱镜色散
            ringGold += line1 * 0.92;
            ringRuby += line2 * 0.85;
            float rad3 = rad * 0.42;
            float line3 = exp(-pow((dist - rad3) / 0.0015, 2.0)) * fade * 0.65 * (1.0 - prog);
            ringInk += line3 * 0.55;
            ringSpec += crest * 1.15;
        } else if (isWash > 0.5) {
            // 换页触水折射大波：外圈淡墨 + 内圈绯红与古金微散射
            ringInk += line1 * 0.72;
            ringRuby += line2 * 0.65;
            float rad3 = rad * 0.38;
            float line3 = exp(-pow((dist - rad3) / 0.0013, 2.0)) * fade * 0.55 * (1.0 - prog);
            ringGold += line3;
            ringSpec += crest * 0.9;
        } else if (kind > 0.5) {
            // 指针划水：极轻古金水纹
            ringGold += line1 * 0.55;
            ringSpec += crest * 0.45;
        } else {
            // 音乐雨滴：克制淡墨/霜银双圈
            ringInk += (line1 + line2 * 0.82);
            ringSpec += crest * 0.58;
        }
    }

    vec2 rUv = uv + refractOff;

    // 水面：地平线（与 DOM 的 --pm-hz 同为 62%）以下是镜面，采样上方镜像 + 深度递增的横向波纹
    const float HZ = 0.62;
    float waterOn = 1.0 - uSubview;
    float below = step(HZ, uv.y) * waterOn;
    float depth = max(0.0, uv.y - HZ);
    float wobAmp = depth * (0.018 + 0.05 * uFlow) * (1.0 + uEnergy * 0.6);
    float wob = (sin(depth * 120.0 / (0.35 + depth * 2.4) - uWaterT * 1.7 + uv.x * 2.4) * 0.55
        + (noise(vec2(uv.x * 7.0, depth * 46.0 - uWaterT * 0.8)) - 0.5) * 1.1) * wobAmp;
    if (below > 0.5) rUv = vec2(rUv.x + wob, 2.0 * HZ - rUv.y + wob * 0.35);
    vec2 rP = vec2(rUv.x * aspect, rUv.y);
    float dispAmt = length(refractOff);

    // 2. 手工宣纸纤维质感 + 湿润水彩晕染底色 + 远景水镜天际微光
    float fiberH = noise(rP * vec2(160.0, 26.0)) * 0.55 + noise(rP * vec2(28.0, 145.0)) * 0.45;
    float grain = noise(rP * 420.0);
    float wash1 = fbm(rP * 2.1 + vec2(uTime * 0.018, -uTime * 0.012));
    float wash2 = fbm(rP * 3.8 - vec2(uTime * 0.014, uTime * 0.016));
    // 地平线上方一层薄雾，下方的镜面在着色末尾处理
    float horizonSheen = smoothstep(HZ - 0.2, HZ, uv.y) * (1.0 - step(HZ, uv.y)) * waterOn * (0.55 + 0.45 * sin(rP.x * 5.2 + uTime * 0.42 + wash1 * 3.0));

    // 晶簇中心锚点（子视图打开时跟随平滑左移）
    vec2 anchor = vec2(mix(0.5, 0.155, uSubview) * aspect, mix(0.585, 0.49, uSubview));
    float distAnchor = length(rP - anchor);

    // 光学焦散：在晶簇四周的浅水镜上柔和流转（含微小 RGB 棱镜色散）
    float c1 = causticPattern(rP * 1.45 + refractOff * 2.2 + vec2(0.0, uTime * 0.04), uTime * (0.85 + uEnergy * 0.65));
    float c2 = causticPattern(rP * 1.52 - refractOff * 1.8 + vec2(0.035, -0.02), uTime * (0.82 + uEnergy * 0.65) + 0.9);
    float causticMask = exp(-distAnchor * distAnchor * 3.2) * (0.66 + uEnergy * 0.58);
    float softWideWash = exp(-distAnchor * distAnchor * 1.38);

    // 鼠标微光漫反射
    vec2 ptrP = vec2(uPointer.x * aspect, uPointer.y);
    float ptrGlow = exp(-dot(rP - ptrP, rP - ptrP) * 14.0);

    vec3 col;
    if (uLight > 0.5) {
        // 浅色旗舰：宣纸象牙白 × 冰青樱粉水彩晕染 × 棱镜色散水波 × 微暖羊皮纸暗角
        vec3 ivoryCenter = vec3(0.994, 0.989, 0.977);
        vec3 ivoryEdge = vec3(0.953, 0.935, 0.898);
        float vig = smoothstep(0.18, 1.25, length((rUv - vec2(0.45, 0.48)) * vec2(aspect * 0.68, 1.0)));
        col = mix(ivoryCenter, ivoryEdge, vig * 0.82);

        // 宣纸纤维与柔和湿水墨起伏
        col -= vec3(0.012, 0.011, 0.010) * (fiberH - 0.5);
        col -= vec3(0.008, 0.008, 0.007) * (grain - 0.5);
        col = mix(col, vec3(0.942, 0.968, 0.986), softWideWash * wash1 * 0.48); // 冰青水彩晕
        col = mix(col, vec3(0.988, 0.918, 0.946), softWideWash * wash2 * 0.40); // 微樱粉晕染
        col = mix(col, vec3(0.962, 0.976, 0.988), clamp(horizonSheen * 0.24, 0.0, 0.24));

        // 冰晶投射在水面的棱镜色散焦散 + 水波唇缘微弱光谱色散
        col += vec3(0.018, 0.056, 0.078) * c1 * causticMask * 0.58;
        col += vec3(0.072, 0.018, 0.038) * c2 * causticMask * 0.46;
        col += vec3(0.06, -0.02, 0.08) * clamp(dispAmt * 18.0, 0.0, 0.22);
        col += vec3(0.025, 0.020, 0.012) * ptrGlow * 0.35;

        // 极克制的淡墨/绯红/古金光学涟漪与水波微高光（留白优先，如参考图般淡雅通透）
        vec3 inkCol = vec3(0.18, 0.17, 0.16);
        vec3 rubyCol = vec3(0.68, 0.10, 0.22);
        vec3 goldCol = vec3(0.70, 0.56, 0.28);
        col = mix(col, inkCol, clamp(ringInk * 0.14, 0.0, 0.18));
        col = mix(col, rubyCol, clamp(ringRuby * 0.16, 0.0, 0.20));
        col = mix(col, goldCol, clamp(ringGold * 0.14, 0.0, 0.18));
        col += vec3(0.032, 0.036, 0.042) * clamp(ringSpec, 0.0, 0.8);
    } else {
        // 深色「夜镜黑曜」：深邃月光黑曜丝绸 × 霜蓝/绯红暗夜折射焦散 × 水镜月光天际
        vec3 obsCenter = vec3(0.064, 0.076, 0.108);
        vec3 obsEdge = vec3(0.030, 0.035, 0.050);
        float vig = smoothstep(0.12, 1.18, length((rUv - vec2(0.36, 0.48)) * vec2(aspect * 0.68, 1.0)));
        col = mix(obsCenter, obsEdge, vig);

        col += vec3(0.007, 0.008, 0.011) * (fiberH - 0.5);
        col += vec3(0.020, 0.038, 0.060) * softWideWash * wash1 * 0.82;
        col += vec3(0.058, 0.014, 0.030) * softWideWash * wash2 * 0.60;
        col += vec3(0.024, 0.036, 0.058) * clamp(horizonSheen * 0.42, 0.0, 0.42);

        // 夜镜冰晶折射流光 + 棱镜色散微晕
        col += vec3(0.055, 0.108, 0.162) * c1 * causticMask * 0.62;
        col += vec3(0.135, 0.028, 0.058) * c2 * causticMask * 0.52;
        col += vec3(0.10, 0.04, 0.16) * clamp(dispAmt * 14.0, 0.0, 0.18);
        col += vec3(0.028, 0.034, 0.050) * ptrGlow * 0.35;

        // 霜银/炽红/香槟金水镜涟漪（克制优雅，不喧宾夺主）
        vec3 silverCol = vec3(0.84, 0.88, 0.95);
        vec3 rubyCol = vec3(0.92, 0.24, 0.40);
        vec3 goldCol = vec3(0.86, 0.74, 0.46);
        col = mix(col, silverCol, clamp(ringInk * 0.16, 0.0, 0.22));
        col = mix(col, rubyCol, clamp(ringRuby * 0.24, 0.0, 0.30));
        col = mix(col, goldCol, clamp(ringGold * 0.20, 0.0, 0.24));
        col += vec3(0.06, 0.075, 0.10) * clamp(ringSpec, 0.0, 0.8);
    }

    // 远景：水下取镜像（rUv 已含波纹与涟漪折射）；切页时两张交叉淡换
    if (uSkyOn.x + uSkyOn.y > 0.0) {
        vec2 st = vec2(0.5 + (rUv.x - 0.5) * min(1.0, aspect / 1.5), clamp(rUv.y, 0.0, 0.998));
        vec3 sky = (texture(uSky, st).rgb - uSkyBase) * uSkyOn.x + (texture(uSkyB, st).rgb - uSkyBaseB) * uSkyOn.y;
        col += sky * (uLight > 0.5 ? 1.0 : 1.4);
    }

    // 水面着色：越深越沉入水色；近地平线一道柔亮反光带；水流时有细长横向闪光，封冻后变成冰晶裂纹
    if (below > 0.5) {
        float deep = smoothstep(0.0, 0.36, depth);
        float nearGlow = exp(-depth * depth / 0.0009);
        vec2 sp = vec2(uv.x * aspect * 3.0, depth * 70.0 - uWaterT * 0.35);
        float streak = pow(noise(vec2(sp.x * 1.4, sp.y * 1.9)), 6.0) * (1.0 - deep * 0.6);
        vec2 fp = vec2(uv.x * aspect, uv.y) * 34.0;
        float frost = abs(noise(fp) - noise(fp * 1.9 + 3.1));
        float frostMask = smoothstep(0.42, 0.76, noise(fp * 0.12 + 7.3));
        float crack = (1.0 - smoothstep(0.0, 0.03, frost)) * frostMask * (1.0 - uFlow) * (1.0 - deep * 0.6);
        if (uLight > 0.5) {
            col = mix(col, vec3(0.925, 0.944, 0.958), 0.16 + deep * 0.42);
            col += vec3(0.020, 0.024, 0.028) * nearGlow;
            col += vec3(0.030, 0.034, 0.040) * streak * uFlow;
            col = mix(col, vec3(0.84, 0.89, 0.94), crack * 0.2);
        } else {
            col = mix(col, vec3(0.020, 0.026, 0.040), 0.22 + deep * 0.5);
            col += vec3(0.040, 0.050, 0.070) * nearGlow;
            col += vec3(0.060, 0.075, 0.100) * streak * uFlow;
            col += vec3(0.070, 0.090, 0.120) * crack * 0.32;
        }
    }

    fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

    const compileShader = (gl, type, src) => {
        const sh = gl.createShader(type);
        if (!sh) return null;
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        return sh;
    };

    const createWebGLWaterMirror = (glCanvas, fxCanvas, options = {}) => {
        const getReduced = typeof options.reduced === 'function' ? options.reduced : () => false;
        const getAudioEnergy = typeof options.audioEnergy === 'function' ? options.audioEnergy : () => 0;
        const isPlayingFn = typeof options.isPlaying === 'function' ? options.isPlaying : () => false;
        const isSubviewFn = typeof options.isSubview === 'function' ? options.isSubview : () => false;
        const getScene = typeof options.scene === 'function' ? options.scene : () => '';

        let width = 0;
        let height = 0;
        let dpr = 1;
        let active = false;
        let destroyed = false;
        let rafId = 0;
        let lastMs = 0;
        let lowRate = false;
        let elapsed = 0;
        let nextDropAt = 0;
        let lastPointerAt = 0;
        let subviewBlend = 0;
        let flowBlend = 0;
        let waterT = 0;
        let pointerX = 0.28;
        let pointerY = 0.48;

        // WebGL2 上下文初始化（失败时无缝走 2D fxCanvas 降级，不抛异常）
        let gl = null;
        let program = null;
        let vao = null;
        let uniforms = null;
        let contextLost = false;
        // 着色器在显卡驱动里编译要几百毫秒：交给后台编，编好之前不查状态（一查就把主线程卡到编完），先露出底下的 CSS 底色
        let pending = null;
        let parallel = null;
        let hasGL = false;

        const initGL = () => {
            if (!glCanvas || typeof glCanvas.getContext !== 'function') return false;
            try {
                gl = glCanvas.getContext('webgl2', {
                    alpha: false,
                    antialias: false,
                    depth: false,
                    stencil: false,
                    powerPreference: 'low-power',
                    preserveDrawingBuffer: false
                });
            } catch (_) {
                gl = null;
            }
            if (!gl) return false;
            const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
            const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
            if (!vs || !fs) {
                if (vs) gl.deleteShader(vs);
                if (fs) gl.deleteShader(fs);
                gl = null;
                return false;
            }
            const prog = gl.createProgram();
            gl.attachShader(prog, vs);
            gl.attachShader(prog, fs);
            gl.linkProgram(prog);
            gl.deleteShader(vs);
            gl.deleteShader(fs);
            program = null;
            pending = prog;
            if (glCanvas.style) glCanvas.style.visibility = 'hidden'; // 没画过的不透明画布是一块黑
            parallel = gl.getExtension('KHR_parallel_shader_compile');
            return true;
        };
        // 每帧问一次「编完没」；没有并行编译扩展的环境直接当作编完（退回原来的同步行为）
        const linkReady = () => {
            if (!pending) return !!program;
            if (parallel && !gl.getProgramParameter(pending, parallel.COMPLETION_STATUS_KHR)) return false;
            const prog = pending;
            pending = null;
            if (glCanvas.style) glCanvas.style.visibility = '';
            if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
                gl.deleteProgram(prog);
                hasGL = false;
                return false;
            }
            program = prog;
            vao = gl.createVertexArray();
            uniforms = {
                res: gl.getUniformLocation(prog, 'uRes'),
                time: gl.getUniformLocation(prog, 'uTime'),
                light: gl.getUniformLocation(prog, 'uLight'),
                energy: gl.getUniformLocation(prog, 'uEnergy'),
                subview: gl.getUniformLocation(prog, 'uSubview'),
                pointer: gl.getUniformLocation(prog, 'uPointer'),
                flow: gl.getUniformLocation(prog, 'uFlow'),
                waterT: gl.getUniformLocation(prog, 'uWaterT'),
                sky: gl.getUniformLocation(prog, 'uSky'),
                skyOn: gl.getUniformLocation(prog, 'uSkyOn'),
                skyBase: gl.getUniformLocation(prog, 'uSkyBase'),
                skyB: gl.getUniformLocation(prog, 'uSkyB'),
                skyBaseB: gl.getUniformLocation(prog, 'uSkyBaseB'),
                ripples: gl.getUniformLocation(prog, 'uRipples[0]'),
                rippleMeta: gl.getUniformLocation(prog, 'uRippleMeta[0]')
            };
            return true;
        };

        hasGL = initGL();

        // 远景画按主题懒加载；上下文丢失后只需重新上传（图片对象保留）
        const skyImg = {};
        let skyTex = {};
        const sky = { cur: '', prev: '', prevOn: 0, from: -1, on: 0 };
        const skyTexture = (kind) => {
            if (!kind) return null;
            if (skyTex[kind]) return skyTex[kind];
            const img = skyImg[kind];
            if (!img) {
                if (typeof global.Image !== 'function') return null;
                const im = new global.Image();
                skyImg[kind] = im;
                im.decoding = 'async';
                im.onload = () => { im.pmReady = true; if (!destroyed && active) ensureLoop(); };
                im.src = `${SKY_DIR}${kind}.webp`;
                return null;
            }
            if (!img.pmReady || !gl || contextLost) return null;
            const tex = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, img);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            skyTex[kind] = tex;
            return tex;
        };
        const fxCtx = fxCanvas && typeof fxCanvas.getContext === 'function' ? fxCanvas.getContext('2d') : null;

        // 并发水波槽位（直接打包为 Float32Array 传给 GLSL）
        const rippleSlots = Array.from({ length: MAX_RIPPLES }, () => ({
            active: 0, x: 0.5, y: 0.5, age: 0, maxR: 0.14, duration: 2.6, strength: 1, kind: 0
        }));
        const rippleVec = new Float32Array(MAX_RIPPLES * 4);
        const rippleMetaVec = new Float32Array(MAX_RIPPLES * 4);
        let rippleCursor = 0;

        // 前景氛围粒子：细雨丝 + 飘浮晶屑花瓣 + 落水珠冠 + 晶簇共鸣星屑 + 偶现流星微光
        const drops = [];
        const petals = [];
        const splashes = [];
        const bursts = [];
        let shock = null;
        let shootingStar = null;
        let nextStarAt = 0;
        let fxHold = 0;
        let fxInk = null;
        let fxInkLight = null;
        const MAX_DROPS = 6;
        const PETAL_COUNT = 18;

        const isLight = () => typeof document !== 'undefined' && document.body?.classList?.contains('light-theme');

        const seedPetals = () => {
            if (petals.length || width <= 0 || height <= 0) return;
            for (let i = 0; i < PETAL_COUNT; i += 1) {
                const kind = i % 5 === 0 ? 'ruby' : (i % 3 === 0 ? 'gold' : (i % 2 === 0 ? 'ice' : 'blush'));
                petals.push({
                    x: Math.random() * width,
                    y: Math.random() * height,
                    vx: (Math.random() - 0.42) * 5,
                    vy: -(3 + Math.random() * 7),
                    size: 1.5 + Math.random() * 2.4,
                    rot: Math.random() * Math.PI * 2,
                    vrot: (Math.random() - 0.5) * 0.6,
                    phase: Math.random() * Math.PI * 2,
                    kind
                });
            }
        };

        const resize = () => {
            if (destroyed) return;
            const host = glCanvas || fxCanvas;
            const rect = host?.getBoundingClientRect?.() || { width: global.innerWidth || 1280, height: global.innerHeight || 720 };
            const w = Math.max(1, Math.round(rect.width || global.innerWidth || 1280));
            const h = Math.max(1, Math.round(rect.height || global.innerHeight || 720));
            // 水面/天空都是柔和渐变，着色器按 1x 渲染再由合成放大看不出差别，却能让集显的片元开销降到约 44%
            const nextDpr = 1;
            if (w === width && h === height && nextDpr === dpr) return;
            width = w;
            height = h;
            dpr = nextDpr;
            if (glCanvas) {
                glCanvas.width = Math.round(width * dpr);
                glCanvas.height = Math.round(height * dpr);
                if (gl && !contextLost) gl.viewport(0, 0, glCanvas.width, glCanvas.height);
            }
            if (fxCanvas) {
                const fxDpr = Math.min(1.5, global.devicePixelRatio || 1);
                fxCanvas.width = Math.round(width * fxDpr);
                fxCanvas.height = Math.round(height * fxDpr);
                if (fxCtx) fxCtx.setTransform(fxDpr, 0, 0, fxDpr, 0, 0);
            }
            petals.length = 0;
            seedPetals();
        };

        const allocRipple = (xPx, yPx, { duration, maxR, strength, kind, age = 0 }) => {
            if (destroyed || width <= 0 || height <= 0) return;
            const slot = rippleSlots[rippleCursor];
            rippleCursor = (rippleCursor + 1) % MAX_RIPPLES;
            slot.active = 1;
            slot.x = Math.max(0, Math.min(1, xPx / width));
            slot.y = Math.max(0, Math.min(1, yPx / height));
            slot.age = age;
            slot.duration = duration;
            slot.maxR = maxR;
            slot.strength = strength;
            slot.kind = kind;
        };

        const spawnDrop = (x, y, strength = 1) => {
            if (destroyed || width <= 0 || height <= 0) return;
            const rx = Number.isFinite(x) ? x : (0.08 + Math.random() * 0.84) * width;
            const ry = Number.isFinite(y) ? y : (0.10 + Math.random() * 0.80) * height;
            allocRipple(rx, ry, {
                duration: 2.5 + Math.random() * 1.15,
                maxR: (0.095 + Math.random() * 0.085) * (0.85 + strength * 0.25),
                strength: (0.82 + Math.random() * 0.35) * Math.min(1.35, strength),
                kind: 0
            });
        };

        const spawnPointer = (x, y) => {
            if (destroyed || width <= 0 || height <= 0) return;
            pointerX = Math.max(0, Math.min(1, x / width));
            pointerY = Math.max(0, Math.min(1, y / height));
            if (!active || getReduced()) return;
            const now = global.performance?.now?.() || Date.now();
            if (now - lastPointerAt < 115) return;
            lastPointerAt = now;
            allocRipple(x, y, {
                duration: 1.15,
                maxR: 0.068 + Math.random() * 0.025,
                strength: 0.85,
                kind: 1
            });
        };

        const spawnWash = (x, y) => {
            if (destroyed || getReduced()) return;
            resize();
            const rx = Number.isFinite(x) ? x : width * 0.56;
            const ry = Number.isFinite(y) ? y : height * 0.44;
            allocRipple(rx, ry, {
                duration: 0.88,
                maxR: 0.64,
                strength: 1.25,
                kind: 2
            });
            ensureLoop();
        };

        const spawnChime = (x, y) => {
            if (destroyed || getReduced()) return;
            resize();
            const rx = Number.isFinite(x) ? x : width * 0.255;
            const ry = Number.isFinite(y) ? y : height * 0.49;
            allocRipple(rx, ry, {
                duration: 1.48,
                maxR: 0.86,
                strength: 1.35,
                kind: 3
            });
            for (let i = 0; i < 16; i += 1) {
                const ang = (i / 16) * Math.PI * 2 + (Math.random() - 0.5) * 0.35;
                const spd = 48 + Math.random() * 94;
                bursts.push({
                    x: rx + Math.cos(ang) * 18,
                    y: ry + Math.sin(ang) * 18,
                    vx: Math.cos(ang) * spd,
                    vy: Math.sin(ang) * spd - 24,
                    age: 0,
                    life: 0.95 + Math.random() * 0.65,
                    size: 2.2 + Math.random() * 3.4,
                    kind: i % 3 === 0 ? 'ruby' : (i % 3 === 1 ? 'gold' : 'ice')
                });
            }
            if (bursts.length > 48) bursts.splice(0, bursts.length - 48);
            ensureLoop();
        };

        // 晶簇迸发（换歌、回到水镜）：从剑身下段的焦点炸开，铺满整面镜子——
        // 空中一道冲击环加一圈放射流光，水面一圈大波，再甩出一把翻转的晶片。k 是晶簇当前的显示比例
        const spawnBurst = (x, y, k = 1) => {
            if (destroyed || !active || getReduced() || !Number.isFinite(x) || !Number.isFinite(y)) return;
            resize();
            allocRipple(x, Math.max(y, height * 0.628), { duration: 1.9, maxR: 1.08, strength: 1.5, kind: 3 });
            const rays = [];
            for (let i = 0; i < 28; i += 1) {
                rays.push([(i + Math.random() * 0.8) / 28 * Math.PI * 2, 0.5 + Math.random() * 0.5, 0.12 + Math.random() * 0.2]);
            }
            shock = { x, y, age: 0, life: 1.3, r: Math.max(width, height) * 0.46 * k, rays };
            for (let i = 0; i < 44; i += 1) {
                // 大半朝上半圈飞，和晶柱的放射方向一致；少数贴着水面横扫出去
                const ang = (Math.random() - 0.5) * Math.PI * (i % 5 === 0 ? 2 : 1.45);
                const spd = (240 + Math.random() * 560) * k;
                bursts.push({
                    x: x + Math.sin(ang) * 26 * k,
                    y: y - Math.cos(ang) * 26 * k,
                    vx: Math.sin(ang) * spd,
                    vy: -Math.cos(ang) * spd,
                    age: 0,
                    life: 0.9 + Math.random() * 0.8,
                    size: (2.8 + Math.random() * 5.2) * Math.max(0.6, k),
                    rot: Math.random() * Math.PI * 2,
                    vrot: (Math.random() - 0.5) * 9,
                    kind: i % 7 === 0 ? 'ruby' : (i % 6 === 1 ? 'gold' : 'ice')
                });
            }
            if (bursts.length > 96) bursts.splice(0, bursts.length - 96);
            ensureLoop();
        };

        const spawnFallingRain = (energy) => {
            if (destroyed || width <= 0 || height <= 0 || drops.length >= MAX_DROPS) return;
            const biasLeft = Math.random() < 0.62;
            const tx = biasLeft ? (0.05 + Math.random() * 0.45) * width : (0.48 + Math.random() * 0.46) * width;
            // 首页的雨大多落进水平线以下的水面；子页没有水面，仍散落整面镜子
            const onWater = subviewBlend < 0.5 && Math.random() < 0.82;
            const ty = (onWater ? 0.64 + Math.random() * 0.26 : 0.15 + Math.random() * 0.70) * height;
            drops.push({
                x: tx,
                y: Math.max(-28, ty - (120 + Math.random() * 130)),
                targetY: ty,
                speed: 310 + Math.random() * 150,
                len: 16 + Math.random() * 16,
                strength: 0.88 + energy * 0.72
            });
        };

        const drawGL = (light, energy) => {
            if (!gl || contextLost || !linkReady()) return;
            for (let i = 0; i < MAX_RIPPLES; i += 1) {
                const s = rippleSlots[i];
                const o = i * 4;
                rippleVec[o] = s.x;
                rippleVec[o + 1] = s.y;
                rippleVec[o + 2] = s.age;
                rippleVec[o + 3] = s.maxR;
                rippleMetaVec[o] = s.duration;
                rippleMetaVec[o + 1] = s.strength;
                rippleMetaVec[o + 2] = s.kind;
                rippleMetaVec[o + 3] = s.active;
            }
            gl.useProgram(program);
            gl.bindVertexArray(vao);
            gl.uniform2f(uniforms.res, glCanvas.width, glCanvas.height);
            gl.uniform1f(uniforms.time, elapsed);
            gl.uniform1f(uniforms.light, light ? 1.0 : 0.0);
            gl.uniform1f(uniforms.energy, energy);
            gl.uniform1f(uniforms.subview, subviewBlend);
            gl.uniform2f(uniforms.pointer, pointerX, pointerY);
            gl.uniform1f(uniforms.flow, flowBlend);
            gl.uniform1f(uniforms.waterT, waterT);
            const want = `${SKY_SCENE[getScene()] || 'horizon'}-${light ? 'light' : 'dark'}`;
            if (want !== sky.cur) {
                if (sky.on > 0.02) { sky.prev = sky.cur; sky.prevOn = sky.on; }
                sky.cur = want;
                sky.from = -1;
            }
            const texA = skyTexture(sky.cur);
            const texB = skyTexture(sky.prev);
            if (texA && sky.from < 0) sky.from = elapsed;
            sky.on = texA ? (getReduced() ? 1 : Math.min(1, Math.max(0, (elapsed - sky.from) / 1.2))) : 0;
            const ease = sky.on * sky.on * (3 - 2 * sky.on);
            // 水镜/曲库的冰峰在子视图里退成淡影；星轨与月雨本就为子视图而画
            const gain = (k) => (k.startsWith('horizon') ? 1 - 0.6 * subviewBlend : 1);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, texA);
            gl.activeTexture(gl.TEXTURE1);
            gl.bindTexture(gl.TEXTURE_2D, texB || texA);
            gl.activeTexture(gl.TEXTURE0);
            gl.uniform1i(uniforms.sky, 0);
            gl.uniform1i(uniforms.skyB, 1);
            gl.uniform2f(uniforms.skyOn, texA ? ease * gain(sky.cur) : 0,
                texB && sky.prev !== sky.cur ? sky.prevOn * (1 - ease) * gain(sky.prev) : 0);
            gl.uniform3fv(uniforms.skyBase, SKY_BASE[sky.cur]);
            gl.uniform3fv(uniforms.skyBaseB, SKY_BASE[sky.prev] || SKY_BASE[sky.cur]);
            if (sky.on >= 1) sky.prev = '';
            gl.uniform4fv(uniforms.ripples, rippleVec);
            gl.uniform4fv(uniforms.rippleMeta, rippleMetaVec);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        };

        const drawFxOverlay = (dt, now, light, playing, energy) => {
            if (!fxCtx || width <= 0 || height <= 0) return;
            // 只剩飘浮晶屑时（没有雨丝、水珠、星屑、冲击环、流星）隔帧重画：它们每秒只挪几像素，整层的清屏和上屏省一半
            if (!fxHold && !drops.length && !splashes.length && !bursts.length && !shock && !shootingStar) { fxHold = dt; return; }
            dt += fxHold;
            fxHold = 0;
            fxCtx.clearRect(0, 0, width, height);

            const inkRgb = light ? '36, 33, 30' : '216, 226, 242';
            const rubyRgb = light ? '168, 22, 50' : '240, 74, 108';
            const goldRgb = light ? '184, 144, 62' : '226, 198, 126';
            const iceRgb = light ? '162, 208, 228' : '142, 196, 232';
            const blushRgb = light ? '232, 178, 198' : '216, 146, 178';
            // 晶屑的颜色只跟主题走，闪烁交给 globalAlpha：不必每帧每粒拼一次颜色字符串再让画布解析
            if (fxInkLight !== light) {
                fxInkLight = light;
                const edge = `rgba(${inkRgb}, 0.18)`;
                fxInk = {
                    ruby: [`rgba(${rubyRgb}, 0.42)`, `rgba(${rubyRgb}, 0.32)`],
                    gold: [`rgba(${goldRgb}, 0.42)`, `rgba(${goldRgb}, 0.32)`],
                    ice: [`rgba(${iceRgb}, 0.3)`, edge],
                    blush: [`rgba(${blushRgb}, 0.3)`, edge]
                };
            }

            // 1) 飘浮手绘感微晶碎片、透光花瓣与细小四芒星芒
            for (let i = 0; i < petals.length; i += 1) {
                const pt = petals[i];
                pt.y += pt.vy * dt * (playing ? (1.05 + energy * 0.55) : 0.72);
                pt.x += (pt.vx + Math.sin(now * 0.0008 + pt.phase) * 5.2) * dt;
                pt.rot += pt.vrot * dt;
                if (pt.y < -16) { pt.y = height + 16; pt.x = Math.random() * width; }
                if (pt.x < -16) pt.x = width + 16;
                if (pt.x > width + 16) pt.x = -16;

                const tw = 0.42 + 0.58 * Math.sin(now * 0.0018 + pt.phase);
                fxCtx.save();
                fxCtx.translate(pt.x, pt.y);
                fxCtx.rotate(pt.rot);
                fxCtx.globalAlpha = tw > 0 ? tw : 0;
                const s = pt.size;
                const ink = fxInk[pt.kind];

                if (pt.kind === 'ruby' || pt.kind === 'gold') {
                    // 璀璨小菱钻 + 微弱四芒星芒
                    fxCtx.fillStyle = ink[0];
                    fxCtx.beginPath();
                    fxCtx.moveTo(0, -s);
                    fxCtx.lineTo(s * 0.65, 0);
                    fxCtx.lineTo(0, s);
                    fxCtx.lineTo(-s * 0.65, 0);
                    fxCtx.closePath();
                    fxCtx.fill();
                    if (tw > 0.78) {
                        fxCtx.strokeStyle = ink[1];
                        fxCtx.lineWidth = 0.65;
                        fxCtx.beginPath();
                        fxCtx.moveTo(-s * 1.6, 0); fxCtx.lineTo(s * 1.6, 0);
                        fxCtx.moveTo(0, -s * 1.6); fxCtx.lineTo(0, s * 1.6);
                        fxCtx.stroke();
                    }
                } else {
                    // 半透明棱镜微晶花瓣（带极细墨线轮廓）
                    fxCtx.fillStyle = ink[0];
                    fxCtx.strokeStyle = ink[1];
                    fxCtx.lineWidth = 0.65;
                    fxCtx.beginPath();
                    fxCtx.moveTo(0, -s * 1.3);
                    fxCtx.lineTo(s * 0.85, -s * 0.15);
                    fxCtx.lineTo(s * 0.2, s * 1.25);
                    fxCtx.lineTo(-s * 0.72, s * 0.2);
                    fxCtx.closePath();
                    fxCtx.fill();
                    fxCtx.stroke();
                }
                fxCtx.restore();
            }

            // 2) 细雨丝（落水瞬间触发 WebGL 光学涟漪 + 微型水珠冠）
            for (let i = drops.length - 1; i >= 0; i -= 1) {
                const d = drops[i];
                d.y += d.speed * dt;
                if (d.y >= d.targetY) {
                    spawnDrop(d.x, d.targetY, d.strength);
                    if (splashes.length < 14) {
                        splashes.push({ x: d.x, y: d.targetY, age: 0, life: 0.22 });
                    }
                    drops.splice(i, 1);
                    continue;
                }
                const g = fxCtx.createLinearGradient(d.x, d.y - d.len, d.x, d.y);
                g.addColorStop(0, `rgba(${inkRgb}, 0)`);
                g.addColorStop(1, `rgba(${inkRgb}, ${light ? '0.24' : '0.32'})`);
                fxCtx.strokeStyle = g;
                fxCtx.lineWidth = 0.9;
                fxCtx.beginPath();
                fxCtx.moveTo(d.x, d.y - d.len);
                fxCtx.lineTo(d.x, d.y);
                fxCtx.stroke();
            }

            // 2.5) 落水瞬间 3 粒微小跳动水珠冠
            for (let i = splashes.length - 1; i >= 0; i -= 1) {
                const sp = splashes[i];
                sp.age += dt;
                if (sp.age >= sp.life) { splashes.splice(i, 1); continue; }
                const p = sp.age / sp.life;
                const arc = Math.sin(p * Math.PI);
                const alpha = (1 - p) * (light ? 0.34 : 0.48);
                fxCtx.fillStyle = `rgba(${inkRgb}, ${alpha.toFixed(3)})`;
                for (let k = -1; k <= 1; k += 1) {
                    const bx = sp.x + k * (3.5 + p * 7.5);
                    const by = sp.y - arc * (k === 0 ? 7.5 : 5.2);
                    fxCtx.beginPath();
                    fxCtx.arc(bx, by, k === 0 ? 1.15 : 0.85, 0, Math.PI * 2);
                    fxCtx.fill();
                }
            }

            // 2.6) 点击晶簇释放的共鸣星屑粒子
            for (let i = bursts.length - 1; i >= 0; i -= 1) {
                const b = bursts[i];
                b.age += dt;
                if (b.age >= b.life || (b.rot !== undefined && subviewBlend > 0.9)) { bursts.splice(i, 1); continue; }
                b.x += b.vx * dt;
                b.y += b.vy * dt;
                b.vx *= Math.pow(0.24, dt);
                b.vy = b.vy * Math.pow(0.28, dt) - 10 * dt;
                const p = b.age / b.life;
                const alpha = Math.pow(1 - p, 1.35) * 0.85 * (b.rot !== undefined ? 1 - subviewBlend : 1);
                const rgb = b.kind === 'ruby' ? rubyRgb : (b.kind === 'gold' ? goldRgb : iceRgb);
                const s = b.size * (1 - p * 0.45);
                if (b.rot !== undefined) {
                    // 迸发甩出的晶片：细长菱形，受光半边和背光半边各一笔，边飞边翻
                    b.rot += b.vrot * dt;
                    const lx = Math.cos(b.rot) * s * 2.7;
                    const ly = Math.sin(b.rot) * s * 2.7;
                    const wx = -Math.sin(b.rot) * s * 0.72;
                    const wy = Math.cos(b.rot) * s * 0.72;
                    fxCtx.fillStyle = `rgba(${light ? rgb : '255, 255, 255'}, ${alpha.toFixed(3)})`;
                    fxCtx.beginPath();
                    fxCtx.moveTo(b.x + lx, b.y + ly); fxCtx.lineTo(b.x + wx, b.y + wy); fxCtx.lineTo(b.x - lx, b.y - ly);
                    fxCtx.fill();
                    fxCtx.fillStyle = `rgba(${light && b.kind === 'ice' ? '74, 124, 162' : rgb}, ${(alpha * 0.82).toFixed(3)})`;
                    fxCtx.beginPath();
                    fxCtx.moveTo(b.x + lx, b.y + ly); fxCtx.lineTo(b.x - wx, b.y - wy); fxCtx.lineTo(b.x - lx, b.y - ly);
                    fxCtx.fill();
                    continue;
                }
                fxCtx.fillStyle = `rgba(${rgb}, ${alpha.toFixed(3)})`;
                fxCtx.beginPath();
                fxCtx.moveTo(b.x, b.y - s);
                fxCtx.lineTo(b.x + s * 0.65, b.y);
                fxCtx.lineTo(b.x, b.y + s);
                fxCtx.lineTo(b.x - s * 0.65, b.y);
                fxCtx.closePath();
                fxCtx.fill();
            }

            // 2.65) 晶簇迸发：焦点一记闪光，冲击环和放射流光冲到镜子边缘再散掉；水面以下留给水波，这里只画空中的半边
            if (shock) {
                shock.age += dt;
                const p = shock.age / shock.life;
                // 迸发途中切去子页：跟着水镜一起退场，不留在歌词和列表上
                if (p >= 1 || subviewBlend > 0.9) shock = null;
                else {
                    const e = 1 - Math.pow(1 - p, 3);
                    const a = Math.pow(1 - p, 1.5) * (1 - subviewBlend);
                    const R = shock.r * e;
                    fxCtx.save();
                    fxCtx.beginPath(); fxCtx.rect(0, 0, width, height * 0.62); fxCtx.clip();
                    fxCtx.globalCompositeOperation = light ? 'source-over' : 'lighter';
                    if (p < 0.34) {
                        const fa = (1 - p / 0.34) * (1 - subviewBlend);
                        const fr = shock.r * (0.3 + p * 0.5);
                        const fg = fxCtx.createRadialGradient(shock.x, shock.y, 0, shock.x, shock.y, fr);
                        fg.addColorStop(0, `rgba(${light ? '255, 255, 255' : '255, 238, 242'}, ${(0.5 * fa).toFixed(3)})`);
                        fg.addColorStop(0.3, `rgba(${light ? '236, 120, 150' : rubyRgb}, ${(0.16 * fa).toFixed(3)})`);
                        fg.addColorStop(1, `rgba(${rubyRgb}, 0)`);
                        fxCtx.fillStyle = fg;
                        fxCtx.fillRect(shock.x - fr, shock.y - fr, fr * 2, fr * 2);
                    }
                    // 流光是一枚枚收尖的光楔：外端宽、朝圆心收成一点
                    fxCtx.beginPath();
                    for (let i = 0; i < shock.rays.length; i += 1) {
                        const [ra, reach, len] = shock.rays[i];
                        const r1 = shock.r * reach * e;
                        const r0 = Math.max(shock.r * 0.05, r1 - shock.r * len * (0.4 + 0.6 * (1 - p)));
                        const sx = Math.sin(ra);
                        const sy = -Math.cos(ra);
                        const hw = 1 + reach * 2.6;
                        fxCtx.moveTo(shock.x + sx * r0, shock.y + sy * r0);
                        fxCtx.lineTo(shock.x + sx * r1 - sy * hw, shock.y + sy * r1 + sx * hw);
                        fxCtx.lineTo(shock.x + sx * (r1 + hw * 3), shock.y + sy * (r1 + hw * 3));
                        fxCtx.lineTo(shock.x + sx * r1 + sy * hw, shock.y + sy * r1 - sx * hw);
                        fxCtx.closePath();
                    }
                    fxCtx.fillStyle = `rgba(${light ? '74, 124, 162' : '214, 234, 255'}, ${(0.46 * a).toFixed(3)})`;
                    fxCtx.fill();
                    fxCtx.beginPath();
                    fxCtx.arc(shock.x, shock.y, R, 0, Math.PI * 2);
                    fxCtx.strokeStyle = `rgba(${light ? '74, 124, 162' : iceRgb}, ${(0.13 * a).toFixed(3)})`;
                    fxCtx.lineWidth = 3 + 22 * (1 - p);
                    fxCtx.stroke();
                    fxCtx.strokeStyle = `rgba(${light ? '74, 124, 162' : '226, 240, 255'}, ${(0.62 * a).toFixed(3)})`;
                    fxCtx.lineWidth = 1.4;
                    fxCtx.stroke();
                    fxCtx.beginPath();
                    fxCtx.arc(shock.x, shock.y, R * 0.7, 0, Math.PI * 2);
                    fxCtx.strokeStyle = `rgba(${rubyRgb}, ${(0.4 * a).toFixed(3)})`;
                    fxCtx.lineWidth = 1;
                    fxCtx.stroke();
                    fxCtx.restore();
                }
            }

            // 2.7) 极克制的偶现星轨掠光（每 ~10 秒于水镜天际轻轻划过一缕纤细流光）
            if (!nextStarAt) nextStarAt = now + 4800;
            if (!shootingStar && now >= nextStarAt) {
                shootingStar = {
                    x: (0.48 + Math.random() * 0.42) * width,
                    y: (0.08 + Math.random() * 0.22) * height,
                    vx: -(240 + Math.random() * 110),
                    vy: 82 + Math.random() * 44,
                    age: 0,
                    life: 0.72
                };
                nextStarAt = now + 8500 + Math.random() * 6500;
            }
            if (shootingStar) {
                shootingStar.age += dt;
                shootingStar.x += shootingStar.vx * dt;
                shootingStar.y += shootingStar.vy * dt;
                const p = shootingStar.age / shootingStar.life;
                if (p >= 1) {
                    shootingStar = null;
                } else {
                    const fade = Math.sin(p * Math.PI);
                    const tx = shootingStar.x - shootingStar.vx * 0.22;
                    const ty = shootingStar.y - shootingStar.vy * 0.22;
                    const sg = fxCtx.createLinearGradient(tx, ty, shootingStar.x, shootingStar.y);
                    sg.addColorStop(0, `rgba(${goldRgb}, 0)`);
                    sg.addColorStop(0.7, `rgba(${goldRgb}, ${(fade * (light ? 0.28 : 0.48)).toFixed(3)})`);
                    sg.addColorStop(1, `rgba(${light ? rubyRgb : '255, 248, 232'}, ${(fade * (light ? 0.42 : 0.75)).toFixed(3)})`);
                    fxCtx.strokeStyle = sg;
                    fxCtx.lineWidth = 1.1;
                    fxCtx.beginPath();
                    fxCtx.moveTo(tx, ty);
                    fxCtx.lineTo(shootingStar.x, shootingStar.y);
                    fxCtx.stroke();
                }
            }

            // 3) 若 WebGL 不可用，自动在 2D 层补画优雅的同心涟漪
            if (!hasGL || contextLost) {
                for (let i = 0; i < MAX_RIPPLES; i += 1) {
                    const s = rippleSlots[i];
                    if (!s.active) continue;
                    const prog = s.age / Math.max(0.001, s.duration);
                    if (prog >= 1) continue;
                    const ease = 1 - Math.pow(1 - prog, 3);
                    const fade = Math.pow(1 - prog, 1.55) * s.strength;
                    const rMain = 4 + s.maxR * Math.min(width, height) * ease;
                    const cx = s.x * width;
                    const cy = s.y * height;
                    const rgb = s.kind === 1 ? goldRgb : inkRgb;
                    fxCtx.beginPath();
                    fxCtx.arc(cx, cy, rMain, 0, Math.PI * 2);
                    fxCtx.strokeStyle = `rgba(${rgb}, ${(0.18 * fade).toFixed(3)})`;
                    fxCtx.lineWidth = s.kind === 2 ? 1.25 : 0.9;
                    fxCtx.stroke();
                    if (s.kind !== 1 && prog > 0.08) {
                        fxCtx.beginPath();
                        fxCtx.arc(cx, cy, rMain * 0.68, 0, Math.PI * 2);
                        fxCtx.strokeStyle = `rgba(${s.kind === 2 ? rubyRgb : inkRgb}, ${(0.12 * fade).toFixed(3)})`;
                        fxCtx.lineWidth = 0.7;
                        fxCtx.stroke();
                    }
                }
            }
        };

        const frame = (now) => {
            rafId = 0;
            if (destroyed || !active) return;
            // 与晶簇循环同一档：高刷屏上约 60 帧封顶，省一半 GPU
            // 暂停静置时（外部告知，且水面已封冻、天空转场和点击爆闪都已结束）降到约 30 帧；细雨涟漪 30 帧看不出差别
            const settled = lowRate && flowBlend < 0.02 && sky.on >= 1 && !shootingStar && bursts.length === 0 && !shock;
            if (lastMs && now - lastMs < (settled ? 30 : 12)) {
                rafId = global.requestAnimationFrame(frame);
                return;
            }
            if (!lastMs) lastMs = now;
            const dt = Math.min(0.05, Math.max(0.001, (now - lastMs) / 1000));
            lastMs = now;
            if (width <= 0 || height <= 0) resize();

            const reduced = getReduced();
            const light = isLight();
            const playing = isPlayingFn();
            const energy = Math.max(0, Math.min(1, Number(getAudioEnergy()) || 0));
            const targetSub = isSubviewFn() ? 1 : 0;
            subviewBlend += (targetSub - subviewBlend) * Math.min(1, dt * 6.5);
            // 暂停时水面约 1.6 秒内封冻，播放时约 0.6 秒解冻
            flowBlend += ((playing ? 1 : 0) - flowBlend) * Math.min(1, dt * (playing ? 1.7 : 0.62));

            if (!reduced) {
                elapsed += dt;
                waterT += dt * flowBlend;
                for (let i = 0; i < MAX_RIPPLES; i += 1) {
                    const s = rippleSlots[i];
                    if (!s.active) continue;
                    s.age += dt;
                    if (s.age >= s.duration) s.active = 0;
                }
                if (now >= nextDropAt) {
                    spawnFallingRain(playing ? energy : 0);
                    const interval = playing
                        ? Math.max(460, 1180 - energy * 620) + Math.random() * 540
                        : 1250 + Math.random() * 980;
                    nextDropAt = now + interval;
                }
                drawGL(light, energy);
                drawFxOverlay(dt, now, light, playing, energy);
                rafId = global.requestAnimationFrame(frame);
            } else {
                // 降低动态时只静绘一帧宣纸底纹，零持续 GPU 占用
                for (let i = 0; i < MAX_RIPPLES; i += 1) rippleSlots[i].active = 0;
                drawGL(light, 0);
                if (fxCtx) fxCtx.clearRect(0, 0, width, height);
            }
        };

        const ensureLoop = () => {
            if (destroyed || !active || rafId) return;
            lastMs = 0;
            rafId = global.requestAnimationFrame(frame);
        };

        const setActive = (on) => {
            const next = Boolean(on) && !destroyed;
            if (next === active) return;
            active = next;
            if (active) {
                resize();
                if (!getReduced()) {
                    // 首帧预置 3 圈光学涟漪，立刻呈现温润水镜感
                    allocRipple(width * 0.14, height * 0.72, { duration: 2.8, maxR: 0.14, strength: 1.0, kind: 0, age: 0.55 });
                    allocRipple(width * 0.36, height * 0.22, { duration: 3.0, maxR: 0.12, strength: 0.9, kind: 0, age: 0.95 });
                    allocRipple(width * 0.28, height * 0.80, { duration: 2.9, maxR: 0.13, strength: 0.88, kind: 0, age: 1.35 });
                }
                nextDropAt = (global.performance?.now?.() || Date.now()) + 550;
                ensureLoop();
            } else if (rafId) {
                global.cancelAnimationFrame(rafId);
                rafId = 0;
            }
        };

        const onLost = (e) => { e.preventDefault(); contextLost = true; };
        const onRestored = () => { contextLost = false; skyTex = {}; hasGL = initGL(); resize(); ensureLoop(); };
        glCanvas?.addEventListener?.('webglcontextlost', onLost);
        glCanvas?.addEventListener?.('webglcontextrestored', onRestored);

        const destroy = () => {
            destroyed = true;
            active = false;
            if (rafId) {
                global.cancelAnimationFrame(rafId);
                rafId = 0;
            }
            glCanvas?.removeEventListener?.('webglcontextlost', onLost);
            glCanvas?.removeEventListener?.('webglcontextrestored', onRestored);
            Object.values(skyImg).forEach((im) => { im.onload = null; });
            if (gl && !contextLost) {
                Object.values(skyTex).forEach((t) => gl.deleteTexture(t));
                if (vao) gl.deleteVertexArray(vao);
                if (program) gl.deleteProgram(program);
            }
            gl = null;
            program = null;
            vao = null;
            drops.length = 0;
            petals.length = 0;
            splashes.length = 0;
            bursts.length = 0;
            shock = null;
            shootingStar = null;
        };

        return {
            get isWebGL() { return hasGL && !contextLost; },
            setActive,
            setLowRate(on) { lowRate = Boolean(on); },
            spawnDrop,
            spawnPointer,
            spawnWash,
            spawnChime,
            spawnBurst,
            resize,
            destroy
        };
    };

    global.MusicPrismWebGL = Object.freeze({ createWebGLWaterMirror });
})(window);
