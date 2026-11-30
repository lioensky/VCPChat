/*
 * 映画（mv）舞台的渲染核心：一张 HDR 画布 + 后期（泛光、色散、暗角、颗粒、闪白、淡出）。
 *
 * 每一帧只由歌曲时间 t 决定（分镜和镜头里不用 Math.random / Date.now），
 * 所以暂停、拖动进度、重进舞台看到的都是同一帧；以后要导出视频也走这条路。
 *
 * 坐标：分镜按「逻辑像素」排版，高固定 1080，宽 = 1080 × 窗口宽高比。
 * 画布实际像素 = 逻辑像素 × scale，排版代码不用管。
 *
 * 颜色：HDR 画布里是线性色，超过 ~0.8 的部分会泛光。Canvas2D 图层是 sRGB，
 * 合成时解码成线性，可以乘 gain 让它发光。
 */
(function (global) {
    'use strict';

    const LOGICAL_H = 1080;

    /* ───────────── 小工具（确定性） ───────────── */

    const clamp = (v, a = 0, b = 1) => (v < a ? a : v > b ? b : v);
    const lerp = (a, b, k) => a + (b - a) * k;
    const smooth = (a, b, x) => { const k = clamp((x - a) / (b - a)); return k * k * (3 - 2 * k); };
    const ease = Object.freeze({
        linear: k => k,
        outCubic: k => 1 - Math.pow(1 - k, 3),
        inCubic: k => k * k * k,
        inOutCubic: k => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2),
        outExpo: k => (k >= 1 ? 1 : 1 - Math.pow(2, -10 * k)),
        inOutSine: k => -(Math.cos(Math.PI * k) - 1) / 2,
        outBack: (k, s = 1.6) => 1 + (s + 1) * Math.pow(k - 1, 3) + s * Math.pow(k - 1, 2)
    });
    // 0→1 走过 [a, b]，带缓动
    const prog = (x, a, b, fn = ease.outCubic) => fn(clamp((x - a) / Math.max(1e-6, b - a)));
    const hash = (n) => { const s = Math.sin(n * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); };
    const hashStr = (str) => {
        let h = 2166136261;
        const s = String(str ?? '');
        for (let i = 0; i < s.length; i += 1) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
        return h >>> 0;
    };
    const rng = (seed) => {
        let a = (typeof seed === 'number' ? seed : hashStr(seed)) >>> 0;
        return () => {
            a = (a + 0x6D2B79F5) >>> 0;
            let t = a;
            t = Math.imul(t ^ (t >>> 15), t | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    };
    // 逐帧抖动（颗粒、闪烁）按 24 格/秒取整，暂停时画面不跳
    const frameIdx = t => Math.floor(t * 24 + 1e-6);
    const srgbToLinear = c => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
    const hexRgb = (hex) => {
        const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
        if (!m) return [1, 1, 1];
        const n = parseInt(m[1], 16);
        return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
    };
    const linear = hex => hexRgb(hex).map(srgbToLinear);

    /* ───────────── 调色板（全片统一） ───────────── */

    const PALETTE = Object.freeze({
        ink: '#07080d',        // 夜底
        night: '#0d1020',      // 深蓝夜
        bone: '#efe8dc',       // 骨白（主文字）
        paper: '#f2ece0',      // 纸
        cyan: '#41e2ff',       // Nova 的青
        pink: '#ff5a9b',       // 信号粉
        gold: '#ffc46b',       // 暖金
        amber: '#ff8a3c',
        violet: '#6c5cff',
        dim: '#8a8fa3'
    });
    const rgba = (key, a = 1) => {
        const [r, g, b] = hexRgb(PALETTE[key] || key);
        return `rgba(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)},${a})`;
    };

    /* ───────────── 字体 ───────────── */

    const FONTS = Object.freeze({
        sans: '"Noto Sans SC Variable","Noto Sans CJK SC","Source Han Sans SC","PingFang SC","Microsoft YaHei UI","Microsoft YaHei",sans-serif',
        // 窄体 HUD 字：Windows 自带 Bahnschrift（DIN 风格，可调宽度）
        narrow: '"Bahnschrift","DIN Alternate","Roboto Condensed","Arial Narrow","Noto Sans SC Variable",sans-serif',
        mono: '"Cascadia Mono","JetBrains Mono","Consolas","SF Mono","Menlo","DejaVu Sans Mono",monospace',
        // 展示大字：拉丁字用最粗的黑体，中文落到 Noto
        display: '"Arial Black","Segoe UI Black","Noto Sans SC Variable","Noto Sans CJK SC","Microsoft YaHei",sans-serif',
        serif: '"Georgia","Times New Roman","Noto Serif CJK SC","Songti SC","SimSun",serif',
        kai: '"KaiTi","STKaiti","Kaiti SC","AR PL UKai CN","Noto Serif CJK SC",serif'
    });
    const font = (family, px, weight = 400, style = '') => `${style ? `${style} ` : ''}${weight} ${Math.max(1, px).toFixed(1)}px ${FONTS[family] || family}`;

    const graphemeSeg = (() => { try { return new Intl.Segmenter('zh', { granularity: 'grapheme' }); } catch (_) { return null; } })();
    const wordSeg = (() => { try { return new Intl.Segmenter('zh', { granularity: 'word' }); } catch (_) { return null; } })();
    const graphemes = s => (graphemeSeg ? [...graphemeSeg.segment(String(s))].map(x => x.segment) : Array.from(String(s)));
    const isLatin = s => /[A-Za-z]/.test(s) && !/[぀-ヿ㐀-鿿가-힯]/.test(s);
    const readable = s => /[\p{L}\p{N}]/u.test(String(s ?? ''));

    /*
     * 一句歌词拆成「词」，每个词有开始/结束时间（秒）。
     * 有逐词时间就用；只有逐字（行内均分）时，按分词把字并回词。
     */
    const wordCache = new WeakMap();
    const wordsOf = (line) => {
        if (!line) return [];
        const hit = wordCache.get(line);
        if (hit) return hit;
        const text = String(line.fullText || '');
        const raw = Array.isArray(line.resolvedWords) && line.resolvedWords.length ? line.resolvedWords : [];
        const gs = graphemes(text);
        let out = [];
        const perGrapheme = raw.length === gs.length && raw.every(w => graphemes(w.text).length <= 1);
        if (raw.length && !perGrapheme) {
            out = raw.map(w => ({ text: String(w.text), start: w.startTime, end: w.endTime }));
        } else {
            const times = raw.length === gs.length ? raw : null;
            const dur = Math.max(0.4, (line.endTime || line.startTime + 3) - line.startTime);
            const at = (i) => (times ? times[Math.min(i, times.length - 1)].startTime : line.startTime + dur * i / Math.max(1, gs.length));
            const endAt = (i) => (times ? times[Math.min(i, times.length - 1)].endTime : line.startTime + dur * (i + 1) / Math.max(1, gs.length));
            const pieces = wordSeg ? [...wordSeg.segment(text)] : gs.map((g, i) => ({ segment: g, index: i }));
            // 把字符下标换成字素下标
            const gStart = [];
            let o = 0;
            gs.forEach((g) => { gStart.push(o); o += g.length; });
            const gAt = (ci) => { let k = 0; while (k + 1 < gStart.length && gStart[k + 1] <= ci) k += 1; return k; };
            for (const p of pieces) {
                const g0 = gAt(p.index);
                const g1 = gAt(p.index + p.segment.length - 1);
                out.push({ text: p.segment, start: at(g0), end: endAt(g1) });
            }
        }
        // 空格并到前一个词后面，保证拼回去就是原句
        const merged = [];
        for (const w of out) {
            if (!w.text.trim() && merged.length) merged[merged.length - 1].text += w.text;
            else merged.push({ ...w });
        }
        const frozen = Object.freeze(merged.map(w => Object.freeze({ ...w, core: w.text.trim(), space: /\s$/.test(w.text) })));
        wordCache.set(line, frozen);
        return frozen;
    };

    /* ───────────── WebGL 部分 ───────────── */

    const VERT = `
varying vec2 vUv;
void main() {
    vUv = position.xy * 0.5 + 0.5;
    gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

    const GLSL_COMMON = `
precision highp float;
varying vec2 vUv;
uniform vec2 uRes;      // 实际像素
uniform float uScale;   // 实际像素 / 逻辑像素
float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float vnoise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    float a = hash12(i), b = hash12(i + vec2(1.0, 0.0)), c = hash12(i + vec2(0.0, 1.0)), d = hash12(i + vec2(1.0, 1.0));
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
float fbm(vec2 p) { float s = 0.0, a = 0.5; for (int i = 0; i < 5; i++) { s += a * vnoise(p); p = p * 2.03 + 17.1; a *= 0.5; } return s; }
// 逻辑像素坐标（左上为原点，y 向下）
vec2 fragPx() { return vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y) / uScale; }
float pxLine(float d, float w) { float aa = 0.75 / uScale; return 1.0 - smoothstep(w * 0.5 - aa, w * 0.5 + aa, abs(d)); }
`;

    const createEngine = (canvas, THREE) => {
        const T = THREE;
        const renderer = new T.WebGLRenderer({ canvas, antialias: false, alpha: false, depth: true, stencil: false, powerPreference: 'high-performance', preserveDrawingBuffer: false });
        renderer.debug.checkShaderErrors = Boolean(global.__mvDebug);
        renderer.outputColorSpace = T.LinearSRGBColorSpace;
        renderer.toneMapping = T.NoToneMapping;
        renderer.autoClear = false;
        renderer.setPixelRatio(1);

        const tri = new T.BufferGeometry();
        tri.setAttribute('position', new T.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
        const ortho = new T.OrthographicCamera(-1, 1, 1, -1, 0, 1);
        const disposables = new Set([tri]);

        const size = { w: 1, h: 1, W: LOGICAL_H * 16 / 9, H: LOGICAL_H, scale: 1 };
        const shared = { uRes: { value: new T.Vector2(1, 1) }, uScale: { value: 1 } };

        // 全屏着色器：frag 里写 void main()，可以用 GLSL_COMMON 的函数
        class Pass {
            constructor(frag, uniforms = {}, blend = 'none') {
                const u = { ...uniforms, uRes: shared.uRes, uScale: shared.uScale };
                const opts = { vertexShader: VERT, fragmentShader: GLSL_COMMON + frag, uniforms: u, depthTest: false, depthWrite: false };
                if (blend === 'normal') Object.assign(opts, { transparent: true, blending: T.CustomBlending, blendSrc: T.OneFactor, blendDst: T.OneMinusSrcAlphaFactor, blendSrcAlpha: T.OneFactor, blendDstAlpha: T.OneMinusSrcAlphaFactor });
                if (blend === 'add') Object.assign(opts, { transparent: true, blending: T.CustomBlending, blendSrc: T.OneFactor, blendDst: T.OneFactor, blendSrcAlpha: T.ZeroFactor, blendDstAlpha: T.OneFactor });
                this.mat = new T.ShaderMaterial(opts);
                this.u = u;
                this.mesh = new T.Mesh(tri, this.mat);
                this.mesh.frustumCulled = false;
                this.scene = new T.Scene();
                this.scene.add(this.mesh);
                disposables.add(this.mat);
            }
            set(values) {
                for (const k in values) {
                    const slot = this.u[k];
                    if (!slot) continue;
                    const v = values[k];
                    if (Array.isArray(v) && slot.value && slot.value.fromArray) slot.value.fromArray(v);
                    else slot.value = v;
                }
                return this;
            }
            render(target) {
                renderer.setRenderTarget(target || null);
                renderer.render(this.scene, ortho);
            }
        }

        const makeRT = (w, h, opts = {}) => {
            const rt = new T.WebGLRenderTarget(Math.max(1, w), Math.max(1, h), {
                type: T.HalfFloatType, format: T.RGBAFormat, depthBuffer: Boolean(opts.depth), stencilBuffer: false,
                minFilter: T.LinearFilter, magFilter: T.LinearFilter, generateMipmaps: false
            });
            disposables.add(rt);
            return rt;
        };

        /* Canvas2D 图层：逻辑坐标作画，上传成纹理 */
        class Layer {
            constructor() {
                this.canvas = document.createElement('canvas');
                this.ctx = this.canvas.getContext('2d');
                this.tex = new T.CanvasTexture(this.canvas);
                // 存成普通 RGBA8、在合成着色器里自己解 sRGB：浏览器把 2D 画布传成纹理时只有这种格式走显卡内拷贝，
                // 存成 sRGB 格式会退回「读回内存再上传」，每帧两张整幅画布能把显卡进程压满、整页卡死
                this.tex.colorSpace = T.NoColorSpace ?? '';
                this.tex.premultiplyAlpha = true;
                this.tex.generateMipmaps = false;
                this.tex.minFilter = T.LinearFilter;
                this.tex.magFilter = T.LinearFilter;
                disposables.add(this.tex);
                // 记下这一帧有没有往上画东西：空层不上传也不合成（合成一张全透明的层本来就什么都不变）
                this.touched = true;
                const ctx = this.ctx;
                for (const k of ['fill', 'stroke', 'fillRect', 'strokeRect', 'drawImage', 'fillText', 'strokeText', 'putImageData']) {
                    const fn = ctx[k];
                    ctx[k] = (...args) => { this.touched = true; return fn.apply(ctx, args); };
                }
            }
            fit() {
                const w = size.w, h = size.h;
                if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; this.tex.dispose(); }
            }
            clear() {
                const c = this.ctx;
                c.setTransform(1, 0, 0, 1, 0, 0);
                c.globalAlpha = 1;
                c.globalCompositeOperation = 'source-over';
                c.filter = 'none';
                c.clearRect(0, 0, this.canvas.width, this.canvas.height);
                c.setTransform(size.scale, 0, 0, size.scale, 0, 0);
                c.textBaseline = 'alphabetic';
                c.textAlign = 'left';
                this.touched = false;
                return c;
            }
            upload() {
                if (!this.touched) return null;
                if (!quiet) this.tex.needsUpdate = true;
                return this.tex;
            }
        }
        const layers = [new Layer(), new Layer()];
        // 预热时（后台先画别的镜头）不上传 2D 层：那一帧的结果本来就不显示
        let quiet = false;
        const setQuiet = (v) => { quiet = Boolean(v); };

        const compSrc = `
uniform sampler2D tSrc; uniform float uOpacity; uniform float uGain; uniform vec3 uTint;
vec3 srgbDecode(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
void main() { vec4 c = texture2D(tSrc, vUv); c.rgb = srgbDecode(c.rgb); gl_FragColor = vec4(c.rgb * uTint * uGain, c.a) * uOpacity; }`;
        const compNormal = new Pass(compSrc, { tSrc: { value: null }, uOpacity: { value: 1 }, uGain: { value: 1 }, uTint: { value: new T.Vector3(1, 1, 1) } }, 'normal');
        const compAdd = new Pass(compSrc, { tSrc: { value: null }, uOpacity: { value: 1 }, uGain: { value: 1 }, uTint: { value: new T.Vector3(1, 1, 1) } }, 'add');
        const comp = (tex, target, { mode = 'normal', opacity = 1, gain = 1, tint = [1, 1, 1] } = {}) => {
            if (!tex) return;
            const p = mode === 'add' ? compAdd : compNormal;
            p.set({ tSrc: tex, uOpacity: opacity, uGain: gain, uTint: tint }).render(target);
        };

        const clearPass = new Pass('uniform vec3 uColor; void main() { gl_FragColor = vec4(uColor, 1.0); }', { uColor: { value: new T.Vector3() } });
        const clear = (target, rgb) => clearPass.set({ uColor: rgb }).render(target);

        /* 泛光：亮部 → 半分辨率起五级双重 Kawase 下采样 → 逐级上采样叠回 */
        const bright = new Pass(`
uniform sampler2D tSrc; uniform float uThreshold; uniform float uKnee;
void main() {
    vec3 c = texture2D(tSrc, vUv).rgb;
    float l = max(c.r, max(c.g, c.b));
    float soft = clamp(l - uThreshold + uKnee, 0.0, 2.0 * uKnee);
    soft = soft * soft / (4.0 * uKnee + 1e-4);
    float w = max(soft, l - uThreshold) / max(l, 1e-4);
    gl_FragColor = vec4(min(c * w, vec3(24.0)), 1.0);
}`, { tSrc: { value: null }, uThreshold: { value: 0.8 }, uKnee: { value: 0.5 } });
        const down = new Pass(`
uniform sampler2D tSrc; uniform vec2 uTexel;
void main() {
    vec2 h = uTexel * 0.5;
    vec3 s = texture2D(tSrc, vUv).rgb * 4.0;
    s += texture2D(tSrc, vUv - h).rgb + texture2D(tSrc, vUv + h).rgb;
    s += texture2D(tSrc, vUv + vec2(h.x, -h.y)).rgb + texture2D(tSrc, vUv - vec2(h.x, -h.y)).rgb;
    gl_FragColor = vec4(s / 8.0, 1.0);
}`, { tSrc: { value: null }, uTexel: { value: new T.Vector2() } });
        const up = new Pass(`
uniform sampler2D tSrc; uniform sampler2D tBase; uniform vec2 uTexel; uniform float uMix;
void main() {
    vec2 h = uTexel * 0.5;
    vec3 s = texture2D(tSrc, vUv + vec2(-h.x * 2.0, 0.0)).rgb;
    s += texture2D(tSrc, vUv + vec2(-h.x, h.y)).rgb * 2.0;
    s += texture2D(tSrc, vUv + vec2(0.0, h.y * 2.0)).rgb;
    s += texture2D(tSrc, vUv + vec2(h.x, h.y)).rgb * 2.0;
    s += texture2D(tSrc, vUv + vec2(h.x * 2.0, 0.0)).rgb;
    s += texture2D(tSrc, vUv + vec2(h.x, -h.y)).rgb * 2.0;
    s += texture2D(tSrc, vUv + vec2(0.0, -h.y * 2.0)).rgb;
    s += texture2D(tSrc, vUv + vec2(-h.x, -h.y)).rgb * 2.0;
    gl_FragColor = vec4(texture2D(tBase, vUv).rgb + s / 12.0 * uMix, 1.0);
}`, { tSrc: { value: null }, tBase: { value: null }, uTexel: { value: new T.Vector2() }, uMix: { value: 1 } });

        const finalPass = new Pass(`
uniform sampler2D tScene; uniform sampler2D tBloom;
uniform float uBloom, uHalation, uExposure, uCA, uVignette, uGrain, uFlash, uFade, uFrame, uLift;
uniform vec3 uFlashColor; uniform vec2 uShake;
uniform float uGlitch, uBars, uInvert, uSoft, uSeed, uZoom; uniform vec2 uLeak;
vec3 shoulder(vec3 c) { vec3 k = vec3(0.78); vec3 o = max(c - k, 0.0); return min(c, k) + (1.0 - k) * o / (o + (1.0 - k)); }
void main() {
    // 推镜：切镜瞬间画面略放大再回落
    vec2 uv = (vUv - 0.5) / (1.0 + uZoom) + 0.5 + uShake;
    // 切镜材质：故障横切（按条带错位）
    float ca = uCA;
    if (uGlitch > 0.001) {
        float band = floor(uv.y * 18.0 + uSeed * 7.0);
        float r = hash12(vec2(band, uSeed));
        float on = step(0.5, r);
        uv.x += (hash12(vec2(band * 1.7, uSeed + 3.0)) - 0.5) * 0.16 * uGlitch * on;
        ca += uGlitch * on * 3.0;
    }
    vec2 d = uv - 0.5;
    vec3 col;
    if (ca > 0.001) {
        vec2 o = d * ca * 0.006;
        col = vec3(texture2D(tScene, uv + o).r, texture2D(tScene, uv).g, texture2D(tScene, uv - o).b);
    } else col = texture2D(tScene, uv).rgb;
    // 失焦进：一圈 8 个采样
    if (uSoft > 0.001) {
        vec2 rr = vec2(uSoft * 0.014 * uRes.y / uRes.x, uSoft * 0.014);
        vec3 acc = col;
        for (int i = 0; i < 8; i++) {
            float a = float(i) * 0.785398;
            acc += texture2D(tScene, uv + vec2(cos(a), sin(a)) * rr).rgb;
            acc += texture2D(tScene, uv + vec2(cos(a + 0.39), sin(a + 0.39)) * rr * 0.5).rgb;
        }
        col = acc / 17.0;
    }
    vec3 bl = texture2D(tBloom, uv).rgb;
    col += bl * uBloom;
    col += bl * vec3(1.0, 0.32, 0.22) * uHalation;
    // 柔切漏光
    if (uLeak.x > 0.001) col += uLeak.x * vec3(1.0, 0.42, 0.3) * exp(-pow((vUv.x - uLeak.y) * 2.4 + (vUv.y - 0.5) * 0.7, 2.0) * 2.5) * (0.5 + 0.5 * vUv.y);
    col *= uExposure;
    col = shoulder(col);
    float vig = smoothstep(0.95, 0.25, length(d * vec2(1.0, 0.85)) * 1.15);
    col *= mix(1.0, vig, uVignette);
    col = mix(col, uFlashColor, clamp(uFlash, 0.0, 1.0));
    col *= 1.0 - clamp(uFade, 0.0, 1.0);
    // 暗部压一下，让黑底真黑
    col = col * col / (col + 0.016);
    col = col + uLift * (1.0 - col);
    col = pow(max(col, 0.0), vec3(1.0 / 2.2));
    // 冲击帧：反相；遮幅：上下黑边合拢
    col = mix(col, 1.0 - col, clamp(uInvert, 0.0, 1.0));
    float bar = clamp(uBars, 0.0, 1.0) * 0.5;
    col *= step(bar, vUv.y) * step(vUv.y, 1.0 - bar);
    vec2 gp = floor(gl_FragCoord.xy / max(1.0, uScale * 0.9));
    float g = hash12(gp + vec2(uFrame * 7.13, uFrame * 3.7)) - 0.5;
    float lum = dot(col, vec3(0.3, 0.6, 0.1));
    col += g * uGrain * 0.05 * (0.35 + 0.65 * (1.0 - abs(lum - 0.45) * 1.6));
    col += (hash12(gl_FragCoord.xy + uFrame) - 0.5) / 255.0;
    gl_FragColor = vec4(col, 1.0);
}`, {
            tScene: { value: null }, tBloom: { value: null }, uBloom: { value: 0.6 }, uHalation: { value: 0.15 }, uExposure: { value: 1 },
            uCA: { value: 0 }, uVignette: { value: 0.5 }, uGrain: { value: 0.35 }, uFlash: { value: 0 }, uFade: { value: 0 }, uFrame: { value: 0 },
            uLift: { value: 0 }, uFlashColor: { value: new T.Vector3(1, 1, 1) }, uShake: { value: new T.Vector2() },
            uGlitch: { value: 0 }, uBars: { value: 0 }, uInvert: { value: 0 }, uSoft: { value: 0 }, uSeed: { value: 0 }, uZoom: { value: 0 }, uLeak: { value: new T.Vector2() }
        });

        let hdr = null;
        let bloomRTs = [];
        let upRTs = [];
        const LEVELS = 5;

        const resize = (w, h, logicalW, logicalH) => {
            w = Math.max(2, Math.round(w)); h = Math.max(2, Math.round(h));
            size.w = w; size.h = h;
            size.H = LOGICAL_H;
            size.W = LOGICAL_H * (logicalW || w) / Math.max(1, logicalH || h);
            size.scale = h / LOGICAL_H;
            shared.uRes.value.set(w, h);
            shared.uScale.value = size.scale;
            renderer.setSize(w, h, false);
            if (hdr) hdr.setSize(w, h); else hdr = makeRT(w, h, { depth: true });
            let bw = Math.max(2, w >> 1), bh = Math.max(2, h >> 1);
            for (let i = 0; i < LEVELS; i += 1) {
                if (bloomRTs[i]) bloomRTs[i].setSize(bw, bh); else bloomRTs[i] = makeRT(bw, bh);
                if (upRTs[i]) upRTs[i].setSize(bw, bh); else upRTs[i] = makeRT(bw, bh);
                bw = Math.max(2, bw >> 1); bh = Math.max(2, bh >> 1);
            }
            layers.forEach(l => l.fit());
        };

        const DEFAULT_POST = Object.freeze({ bloom: 0.55, halation: 0.12, exposure: 1, ca: 0.15, vignette: 0.55, grain: 0.35, flash: 0, fade: 0, threshold: 0.78, knee: 0.45, lift: 0, flashColor: [1, 1, 1], shake: 0, glitch: 0, bars: 0, invert: 0, soft: 0, zoom: 0, leak: 0, leakX: 0 });
        const present = (post, t) => {
            const p = { ...DEFAULT_POST, ...(post || {}) };
            if (p.bloom > 0.001 || p.halation > 0.001) {
                bright.set({ tSrc: hdr.texture, uThreshold: p.threshold, uKnee: p.knee }).render(bloomRTs[0]);
                for (let i = 1; i < LEVELS; i += 1) {
                    const src = bloomRTs[i - 1];
                    down.set({ tSrc: src.texture, uTexel: [1 / src.width, 1 / src.height] }).render(bloomRTs[i]);
                }
                // 最底层直接当上采样起点
                let src = bloomRTs[LEVELS - 1];
                for (let i = LEVELS - 2; i >= 0; i -= 1) {
                    up.set({ tSrc: src.texture, tBase: bloomRTs[i].texture, uTexel: [1 / src.width, 1 / src.height], uMix: 1 }).render(upRTs[i]);
                    src = upRTs[i];
                }
            }
            finalPass.set({
                tScene: hdr.texture, tBloom: upRTs[0].texture, uBloom: p.bloom, uHalation: p.halation, uExposure: p.exposure,
                uCA: p.ca, uVignette: p.vignette, uGrain: p.grain, uFlash: p.flash, uFade: p.fade, uFrame: frameIdx(t || 0) % 997,
                uLift: p.lift, uFlashColor: p.flashColor,
                uGlitch: p.glitch, uBars: p.bars, uInvert: p.invert, uSoft: p.soft, uZoom: p.zoom, uLeak: [p.leak, p.leakX], uSeed: frameIdx(t || 0) % 61,
                // 震动（方向按帧号取）+ 鼠标视差
                uShake: [(p.shake > 0.01 ? (hash(frameIdx(t || 0)) - 0.5) * 2 * p.shake / size.W : 0) + (p.pan?.[0] || 0), (p.shake > 0.01 ? (hash(frameIdx(t || 0) + 0.5) - 0.5) * 2 * p.shake / size.H : 0) + (p.pan?.[1] || 0)]
            }).render(null);
        };

        /* 图片：加载一次，给 Canvas2D 用（img）也给着色器用（tex） */
        const images = new Map();
        const image = (url) => {
            if (images.has(url)) return images.get(url);
            const rec = { url, img: null, ready: false, failed: false, tex: null, derived: new Map() };
            const img = new Image();
            img.decoding = 'async';
            img.onload = () => { rec.img = img; rec.ready = true; rec.onReady?.(); };
            img.onerror = () => { rec.failed = true; };
            img.src = url;
            images.set(url, rec);
            return rec;
        };
        // 由原图算出来的派生图（线稿、剪影），按 key 缓存
        const derive = (rec, key, fn) => {
            if (!rec?.ready) return null;
            if (rec.derived.has(key)) return rec.derived.get(key);
            let out = null;
            try { out = fn(rec.img); } catch (error) { console.error('[mv] derive', key, error); }
            rec.derived.set(key, out);
            return out;
        };

        const render3d = (scene, camera, target, clearColor = null) => {
            renderer.setRenderTarget(target);
            if (clearColor) { renderer.setClearColor(new T.Color(clearColor[0], clearColor[1], clearColor[2]), 1); renderer.clear(true, true, false); }
            else renderer.clear(false, true, false);
            renderer.render(scene, camera);
        };

        const dispose = () => {
            disposables.forEach((d) => { try { d.dispose(); } catch (_) { /* 已释放 */ } });
            disposables.clear();
            images.clear();
            renderer.dispose();
        };

        return {
            T, renderer, size, layers,
            get hdr() { return hdr; },
            Pass, makeRT, comp, clear, present, resize, image, derive, render3d, dispose, setQuiet,
            track: d => { disposables.add(d); return d; }
        };
    };

    /* ───────────── 由图生成：霓虹线稿、剪影 ───────────── */

    // 去杂色：立绘抠图边上有一圈很淡的半透明碎点（透明度 ≤ 10），头发缝里也有零碎小块。
    // 先把透明度拉成干净的边，再只留和主体连着的大块，最后把主体里的小洞补上。
    const cleanAlpha = (alpha, w, h) => {
        const n = w * h;
        for (let i = 0; i < n; i += 1) alpha[i] = Math.min(1, Math.max(0, (alpha[i] - 0.14) / 0.56));
        const label = new Int32Array(n);
        const stack = new Int32Array(n);
        const flood = (start, id, inside) => {
            let top = 0, size = 0, border = false;
            stack[top++] = start; label[start] = id;
            while (top) {
                const i = stack[--top]; size += 1;
                const x = i % w, y = (i - x) / w;
                if (x === 0 || y === 0 || x === w - 1 || y === h - 1) border = true;
                const nb = [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1];
                for (const j of nb) if (j >= 0 && !label[j] && (alpha[j] > 0) === inside) { label[j] = id; stack[top++] = j; }
            }
            return { size, border };
        };
        // 前景块
        const fg = [];
        for (let i = 0; i < n; i += 1) if (alpha[i] > 0 && !label[i]) fg.push(flood(i, fg.length + 1, true).size);
        const largest = fg.reduce((m, v) => Math.max(m, v), 0);
        const keepMin = Math.max(40, largest * 0.004);
        for (let i = 0; i < n; i += 1) if (label[i] > 0 && fg[label[i] - 1] < keepMin) alpha[i] = 0;
        // 背景里不碰边的小洞：补满
        label.fill(0);
        const holes = [];
        for (let i = 0; i < n; i += 1) if (alpha[i] <= 0 && !label[i]) holes.push(flood(i, holes.length + 1, false));
        const holeMax = n * 0.0006;
        for (let i = 0; i < n; i += 1) {
            const hole = label[i] > 0 ? holes[label[i] - 1] : null;
            if (hole && !hole.border && hole.size < holeMax) alpha[i] = 1;
        }
        return alpha;
    };

    const readCrop = (img, crop, height) => {
        const sx = crop[0] * img.width, sy = crop[1] * img.height;
        const sw = (crop[2] - crop[0]) * img.width, sh = (crop[3] - crop[1]) * img.height;
        const h = Math.round(height), w = Math.round(h * sw / sh);
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        const g = c.getContext('2d', { willReadFrequently: true });
        g.imageSmoothingQuality = 'high';
        g.drawImage(img, sx, sy, sw, sh, 0, 0, w, h);
        const src = g.getImageData(0, 0, w, h).data;
        const alpha = new Float32Array(w * h);
        for (let i = 0, j = 3; i < alpha.length; i += 1, j += 4) alpha[i] = src[j] / 255;
        cleanAlpha(alpha, w, h);
        return { c, g, w, h, src, alpha };
    };

    // 3×3 高斯（去掉生图的细碎纹理，留下真正的线）
    const blur3 = (a, w, h) => {
        const o = new Float32Array(a.length);
        for (let y = 0; y < h; y += 1) {
            for (let x = 0; x < w; x += 1) {
                let s = 0, k = 0;
                for (let dy = -1; dy <= 1; dy += 1) {
                    const yy = Math.min(h - 1, Math.max(0, y + dy));
                    for (let dx = -1; dx <= 1; dx += 1) {
                        const wt = (dx ? 1 : 2) * (dy ? 1 : 2);
                        s += a[yy * w + Math.min(w - 1, Math.max(0, x + dx))] * wt; k += wt;
                    }
                }
                o[y * w + x] = s / k;
            }
        }
        return o;
    };

    // 取图的一块（crop: [x0, y0, x1, y1] 按 0..1），缩到高 h，算出边缘：轮廓（透明度）+ 内部线（亮度）
    const lineArt = (img, { crop = [0, 0, 1, 1], height = 900, inner = 1 } = {}) => {
        const read = readCrop(img, crop, height);
        const { c, g, w, h, src } = read;
        const alpha = smoothAlpha(read.alpha, w, h, 1);
        let lum = new Float32Array(w * h);
        for (let i = 0, j = 0; i < lum.length; i += 1, j += 4) {
            lum[i] = (0.3 * src[j] + 0.59 * src[j + 1] + 0.11 * src[j + 2]) / 255 * alpha[i] + (1 - alpha[i]);
        }
        lum = blur3(lum, w, h);
        const out = g.createImageData(w, h);
        const d = out.data;
        const at = (a, x, y) => a[Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))];
        const sob = (a, x, y) => {
            const gx = -at(a, x - 1, y - 1) - 2 * at(a, x - 1, y) - at(a, x - 1, y + 1) + at(a, x + 1, y - 1) + 2 * at(a, x + 1, y) + at(a, x + 1, y + 1);
            const gy = -at(a, x - 1, y - 1) - 2 * at(a, x, y - 1) - at(a, x + 1, y - 1) + at(a, x - 1, y + 1) + 2 * at(a, x, y + 1) + at(a, x + 1, y + 1);
            return Math.sqrt(gx * gx + gy * gy);
        };
        for (let y = 0; y < h; y += 1) {
            for (let x = 0; x < w; x += 1) {
                const edgeA = Math.min(1, sob(alpha, x, y) * 0.9);
                const a0 = alpha[y * w + x];
                // 内部线：亮度梯度够大的才算线，弱纹理一律不要
                const e = sob(lum, x, y) * 1.8 - 0.4;
                const edgeL = Math.min(1, Math.max(0, e)) * a0 * inner;
                const v = Math.max(edgeA, edgeL * 0.85);
                const k = (y * w + x) * 4;
                d[k] = 255; d[k + 1] = 255; d[k + 2] = 255;
                d[k + 3] = v < 0.08 ? 0 : Math.round(Math.min(1, v) * 255);
            }
        }
        g.putImageData(out, 0, 0);
        return { canvas: c, w, h };
    };

    // 把线稿（lineArt 的结果）描成一笔笔折线：二值化 → 顺着相邻像素串成链 → RDP 化简成带棱角的折线。
    // 返回 { paths: [[x0,y0,x1,y1,...] 归一化 0..1], lens: 每笔长度, total }，按笔画最高点从上往下排，片头逐笔描出来用
    const tracePaths = (line, { height = 420, eps = 1.3, minPts = 8, minLen = 0, keep = 1e9 } = {}) => {
        const h = Math.min(height, line.h), w = Math.max(1, Math.round(line.w * h / line.h));
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const g = c.getContext('2d', { willReadFrequently: true });
        g.drawImage(line.canvas, 0, 0, w, h);
        const src = g.getImageData(0, 0, w, h).data;
        const on = new Uint8Array(w * h), seen = new Uint8Array(w * h);
        for (let i = 0; i < on.length; i += 1) on[i] = src[i * 4 + 3] > 90 ? 1 : 0;
        const mark = (x, y) => { for (let dy = -1; dy <= 1; dy += 1) for (let dx = -1; dx <= 1; dx += 1) { const xx = x + dx, yy = y + dy; if (xx >= 0 && yy >= 0 && xx < w && yy < h) seen[yy * w + xx] = 1; } };
        const RING = [];
        for (let dy = -2; dy <= 2; dy += 1) for (let dx = -2; dx <= 2; dx += 1) if (Math.max(Math.abs(dx), Math.abs(dy)) === 2) RING.push([dx, dy]);
        const rdp = (pts, a, b, out) => {
            let md = 0, mi = -1;
            const ax = pts[a * 2], ay = pts[a * 2 + 1], bx = pts[b * 2], by = pts[b * 2 + 1];
            const L = Math.hypot(bx - ax, by - ay) || 1;
            for (let i = a + 1; i < b; i += 1) { const d = Math.abs((bx - ax) * (ay - pts[i * 2 + 1]) - (ax - pts[i * 2]) * (by - ay)) / L; if (d > md) { md = d; mi = i; } }
            if (md > eps) { rdp(pts, a, mi, out); rdp(pts, mi, b, out); } else out.push(bx, by);
        };
        const paths = [];
        for (let y0 = 0; y0 < h; y0 += 1) {
            for (let x0 = 0; x0 < w; x0 += 1) {
                if (!on[y0 * w + x0] || seen[y0 * w + x0]) continue;
                const pts = [x0, y0];
                let x = x0, y = y0, px = 0, py = 1;
                mark(x, y);
                for (let guard = 0; guard < 4000; guard += 1) {
                    let best = null, bs = -9;
                    for (const [dx, dy] of RING) {
                        const xx = x + dx, yy = y + dy;
                        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
                        const k = yy * w + xx;
                        if (!on[k] || seen[k]) continue;
                        const sc = (dx * px + dy * py) / 2;
                        if (sc > bs) { bs = sc; best = [dx, dy]; }
                    }
                    if (!best) break;
                    x += best[0]; y += best[1]; px = best[0] / 2; py = best[1] / 2;
                    pts.push(x, y); mark(x, y);
                }
                if (pts.length / 2 < minPts) continue;
                const out = [pts[0], pts[1]];
                rdp(pts, 0, pts.length / 2 - 1, out);
                let top = 1;
                for (let i = 0; i < out.length; i += 2) { out[i] /= w; out[i + 1] /= h; top = Math.min(top, out[i + 1]); }
                paths.push({ p: out, top });
            }
        }
        paths.forEach((q) => { let l = 0; const p = q.p; for (let i = 2; i < p.length; i += 2) l += Math.hypot((p[i] - p[i - 2]) * w, (p[i + 1] - p[i - 1]) * h); q.len = l; });
        // 太短的碎线不要；太多时只留最长的那些
        let kept = paths.filter(q => q.len >= minLen);
        if (kept.length > keep) kept = kept.sort((a, b) => b.len - a.len).slice(0, keep);
        kept.sort((a, b) => a.top - b.top);
        const lens = kept.map(q => q.len);
        return { paths: kept.map(q => q.p), lens, total: lens.reduce((s, v) => s + v, 0), tw: w, th: h };
    };

    // 让插画局部动起来：把头发（棕色块）拆成单独一层，按横条切开画，越往下的发尾左右飘得越多；
    // 身体不动，只带一点呼吸起伏。live.t 由管理器每帧写入；amp=0 就是原来的静态画法
    const live = { t: 0, power: 0, reveal: null, sweep: 0 };
    const splits = new WeakMap();
    const splitHair = (img) => {
        if (splits.has(img)) return splits.get(img);
        let out = null;
        try {
            const w = img.width, h = img.height;
            const mk = () => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
            const body = mk(), hair = mk();
            const gb = body.getContext('2d', { willReadFrequently: true });
            gb.drawImage(img, 0, 0);
            const src = gb.getImageData(0, 0, w, h);
            const hd = new ImageData(w, h), d = src.data, o = hd.data;
            let m = new Uint8Array(w * h), n = 0;
            for (let i = 0, j = 0; i < d.length; i += 4, j += 1) {
                const r = d[i], g = d[i + 1], b = d[i + 2], mx = Math.max(r, g, b), mn = Math.min(r, g, b);
                const sat = mx ? (mx - mn) / mx : 0;
                // 棕发：偏红黄、中低亮度、有饱和度（肤色太亮、黑白衣服没饱和度，都不算）
                if (d[i + 3] > 8 && r >= g && g >= b - 6 && sat > 0.2 && mx > 30 && mx < 225 && r - b > 20) m[j] = 1;
            }
            // 闭运算把发丝里的高光、阴影小洞补上，免得一飘就露出碎点
            const R = Math.max(2, Math.round(h / 300));
            const pass = (src2, keep) => {
                const t1 = new Uint8Array(w * h), t2 = new Uint8Array(w * h);
                for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) { let v = keep; for (let k = -R; k <= R && v === keep; k += 1) { const xx = Math.min(w - 1, Math.max(0, x + k)); if (src2[y * w + xx] !== keep) v = 1 - keep; } t1[y * w + x] = v; }
                for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) { let v = keep; for (let k = -R; k <= R && v === keep; k += 1) { const yy = Math.min(h - 1, Math.max(0, y + k)); if (t1[yy * w + x] !== keep) v = 1 - keep; } t2[y * w + x] = v; }
                return t2;
            };
            m = pass(pass(m, 0), 1);
            // 贴着身体（脸、衣服）的那部分头发在身体层里也留一份不动的底，发丝飘开时露出来的是头发而不是黑缝；
            // 外沿靠背景的发尾不留，免得出现重影（在 1/4 分辨率上做膨胀，省时间）
            const q = 4, qw = Math.ceil(w / q), qh = Math.ceil(h / q), near = new Uint8Array(qw * qh);
            for (let y = 0; y < h; y += q) for (let x = 0; x < w; x += q) { const j = y * w + x; if (!m[j] && d[j * 4 + 3] > 128) near[(y / q) * qw + x / q] = 1; }
            const RQ = Math.max(2, Math.round(w * 0.035 / q)), nb = new Uint8Array(qw * qh), nc = new Uint8Array(qw * qh);
            for (let y = 0; y < qh; y += 1) for (let x = 0; x < qw; x += 1) { let v = 0; for (let k = -RQ; k <= RQ && !v; k += 1) { const xx = x + k; if (xx >= 0 && xx < qw && near[y * qw + xx]) v = 1; } nb[y * qw + x] = v; }
            for (let y = 0; y < qh; y += 1) for (let x = 0; x < qw; x += 1) { let v = 0; for (let k = -RQ; k <= RQ && !v; k += 1) { const yy = y + k; if (yy >= 0 && yy < qh && nb[yy * qw + x]) v = 1; } nc[y * qw + x] = v; }
            for (let i = 0, j = 0; i < d.length; i += 4, j += 1) {
                if (m[j] && d[i + 3] > 8) {
                    o[i] = d[i]; o[i + 1] = d[i + 1]; o[i + 2] = d[i + 2]; o[i + 3] = d[i + 3]; n += 1;
                    const x = j % w, y = (j - x) / w;
                    if (!nc[Math.floor(y / q) * qw + Math.floor(x / q)]) d[i + 3] = 0;
                }
            }
            if (n > w * h * 0.02) {
                gb.putImageData(src, 0, 0);
                hair.getContext('2d').putImageData(hd, 0, 0);
                out = { body, hair };
            }
        } catch (error) { out = null; }
        splits.set(img, out);
        return out;
    };
    const strips = (g, img, x, y, w, h, amp, from) => {
        const t = live.t, N = 48, iw = img.width, ih = img.height;
        for (let i = 0; i < N; i += 1) {
            const v = (i + 0.5) / N;
            const k = Math.pow(Math.max(0, (v - from) / (1 - from)), 1.6);
            const dx = (Math.sin(t * 1.4 - v * 4.2) * 0.016 + Math.sin(t * 0.73 - v * 2.3 + 1.3) * 0.008) * w * k * amp * (1 + live.power * 0.5);
            g.drawImage(img, 0, i * ih / N, iw, ih / N + 1, x + dx, y + i * h / N, w, h / N + 1.2);
        }
    };
    // 眨眼时刻只由时间决定：大约四秒一次，偶尔连眨两下
    const blinkAt = (t) => {
        const n = Math.floor(t / 4.1);
        let k = 0;
        for (const m of [n - 1, n]) {
            const h = hash(m * 7.31 + 1.7);
            const t0 = m * 4.1 + h * 1.6;
            for (const s0 of h > 0.72 ? [t0, t0 + 0.3] : [t0]) {
                const d = t - s0;
                if (d >= 0 && d < 0.17) k = Math.max(k, Math.sin(d / 0.17 * Math.PI));
            }
        }
        return k;
    };
    // 睁眼插画里眼睛的位置（0..1）
    const EYES = {
        bustFront: [[0.352, 0.412, 0.459, 0.485], [0.547, 0.412, 0.654, 0.485]],
        touchSnow: [{ poly: [[0.6411, 0.4219], [0.6571, 0.4155], [0.673, 0.4075], [0.6954, 0.4011], [0.7145, 0.4016], [0.7185, 0.4187], [0.689, 0.4234], [0.6667, 0.4271], [0.6491, 0.4266]], lid: [[0.63, 0.4211], [0.673, 0.4282], [0.7193, 0.4191]] }]
    };
    const eyesFor = (key, c) => {
        if (!EYES[key]) return null;
        const m = ([u, v]) => [(u - c[0]) / (c[2] - c[0]), (v - c[1]) / (c[3] - c[1])];
        return EYES[key].map(e => Array.isArray(e) ? [...m(e), ...m(e.slice(2))] : { poly: e.poly.map(m), lid: e.lid.map(m) });
    };
    // 眼睛：方框 [u0, v0, u1, v1]（正脸，椭圆眼），或 { poly, lid }（侧脸斜眼：眼白多边形 + 合上时的眼线三点）
    const eyeBox = e => Array.isArray(e) ? e : [Math.min(...e.poly.map(p => p[0])), Math.min(...e.poly.map(p => p[1])), Math.max(...e.poly.map(p => p[0])), Math.max(...e.poly.map(p => p[1]))];
    const blink = (a, art, x, y, w, h, alpha = 1) => {
        const k = art?.eyes ? blinkAt(live.t) : 0;
        if (k <= 0.02) return;
        if (!art.skin) { // 肤色取眼下脸颊，只读一次
            const c = art.canvas, [u0, , u1, v1] = eyeBox(art.eyes[0]);
            try { const d = c.getContext('2d').getImageData(Math.round((u0 + u1) / 2 * c.width), Math.round((v1 + 0.03) * c.height), 1, 1).data; art.skin = `rgb(${d[0]},${d[1]},${d[2]})`; } catch { art.skin = 'rgb(251,233,222)'; }
        }
        a.save(); a.globalAlpha = alpha; a.lineCap = 'round'; a.strokeStyle = 'rgba(42,26,30,0.95)';
        for (const e of art.eyes) {
            const [u0, v0, u1, v1] = eyeBox(e), ex = x + u0 * w, ey = y + v0 * h, ew = (u1 - u0) * w, eh = (v1 - v0) * h, cx = ex + ew / 2, cy = ey + eh / 2;
            // 眼皮从上往下盖
            a.save(); a.beginPath();
            if (Array.isArray(e)) a.ellipse(cx, cy + eh * 0.08, ew * 0.52, eh * 0.56, 0, 0, Math.PI * 2);
            else e.poly.forEach(([u, v], i) => (i ? a.lineTo : a.moveTo).call(a, x + u * w, y + v * h));
            a.clip();
            a.fillStyle = art.skin; a.fillRect(ex - 2, ey - 2, ew + 4, (eh * 1.2 + 4) * k);
            a.restore();
            // 合上时的一道睫毛线
            if (k > 0.45) {
                a.beginPath();
                if (Array.isArray(e)) {
                    const ly = ey + eh * (0.1 + 0.62 * k);
                    a.lineWidth = Math.max(1, eh * 0.09);
                    a.moveTo(ex + ew * 0.04, ly - eh * 0.05); a.quadraticCurveTo(cx, ly + eh * 0.16, ex + ew * 0.96, ly - eh * 0.08);
                } else {
                    const [[p0, q0], [p1, q1], [p2, q2]] = e.lid;
                    a.lineWidth = Math.max(1.2, eh * 0.16);
                    a.moveTo(x + p0 * w, y + q0 * h); a.quadraticCurveTo(x + p1 * w, y + q1 * h, x + p2 * w, y + q2 * h);
                }
                a.globalAlpha = alpha * Math.min(1, (k - 0.45) * 4); a.stroke(); a.globalAlpha = alpha;
            }
        }
        a.restore();
    };
    // 冬夜呼气：每三秒多从 (mx, my) 呵出一小团白气，往前上方飘散（画在叠加层）
    const breath = (b, mx, my, h, t) => {
        const ph = (t % 3.4) / 1.9;
        if (ph >= 1) return;
        for (let i = 0; i < 4; i += 1) {
            const q = clamp(ph * 1.25 - i * 0.08);
            if (q <= 0) continue;
            const px = mx + q * h * (0.05 + i * 0.012), py = my - q * h * (0.012 + i * 0.006) + Math.sin(q * 5 + i) * 3, r = h * (0.008 + q * (0.03 + i * 0.006));
            const al = Math.sin(Math.min(1, q * 1.4) * Math.PI) * 0.3 * (1 - i * 0.18);
            const g = b.createRadialGradient(px, py, 0, px, py, r); g.addColorStop(0, `rgba(240,244,250,${al})`); g.addColorStop(1, 'rgba(240,244,250,0)');
            b.fillStyle = g; b.beginPath(); b.arc(px, py, r, 0, Math.PI * 2); b.fill();
        }
    };
    const liveDraw = (g, img, x, y, w, h, amp = 1) => {
        if (!(amp > 0)) { g.drawImage(img, x, y, w, h); return; }
        const br = 0.004 * Math.sin(live.t * 1.5) * amp;
        const H2 = h * (1 + br), Y2 = y - h * br;
        const sp = splitHair(img);
        if (!sp) { strips(g, img, x, Y2, w, H2, amp * 0.35, 0.3); return; }
        g.drawImage(sp.body, x, Y2, w, H2);
        strips(g, sp.hair, x, Y2, w, H2, amp, 0.42);
    };

    // 描线用的「骨架线」：只要外轮廓 + 画里本来的深色勾线（比周围明显暗的细线），
    // 明暗交界、发丝高光这些色块边一律不要——生成图色块多，用亮度梯度会描出一大堆多余的线
    const inkLines = (src, height = 640) => {
        const h = Math.min(height, src.height), w = Math.max(1, Math.round(src.width * h / src.height));
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const g = c.getContext('2d', { willReadFrequently: true });
        g.drawImage(src, 0, 0, w, h);
        const im = g.getImageData(0, 0, w, h), d = im.data, n = w * h;
        const lum = new Float32Array(n), al = new Float32Array(n);
        for (let i = 0; i < n; i += 1) { al[i] = d[i * 4 + 3] / 255; lum[i] = (0.3 * d[i * 4] + 0.59 * d[i * 4 + 1] + 0.11 * d[i * 4 + 2]) / 255; }
        // 积分图求 9×9 局部平均亮度（只算不透明的像素）
        const S = new Float64Array((w + 1) * (h + 1)), C = new Float64Array((w + 1) * (h + 1));
        for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) {
            const i = y * w + x, k = (y + 1) * (w + 1) + x + 1, o = al[i] > 0.5 ? 1 : 0;
            S[k] = lum[i] * o + S[k - 1] + S[k - w - 1] - S[k - w - 2]; C[k] = o + C[k - 1] + C[k - w - 1] - C[k - w - 2];
        }
        const R = Math.max(3, Math.round(h / 160)), out = g.createImageData(w, h), od = out.data;
        for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) {
            const i = y * w + x;
            let v = 0;
            // 外轮廓
            if (al[i] > 0.5) {
                for (let k = 0; k < 4 && !v; k += 1) { const xx = x + [1, -1, 0, 0][k], yy = y + [0, 0, 1, -1][k]; if (xx < 0 || yy < 0 || xx >= w || yy >= h || al[yy * w + xx] <= 0.5) v = 1; }
                if (!v) {
                    const x0 = Math.max(0, x - R), x1 = Math.min(w, x + R + 1), y0 = Math.max(0, y - R), y1 = Math.min(h, y + R + 1);
                    const a = (k1, k2) => k1 * (w + 1) + k2;
                    const cnt = C[a(y1, x1)] - C[a(y0, x1)] - C[a(y1, x0)] + C[a(y0, x0)];
                    const mean = cnt ? (S[a(y1, x1)] - S[a(y0, x1)] - S[a(y1, x0)] + S[a(y0, x0)]) / cnt : lum[i];
                    if (lum[i] < 0.3 && mean - lum[i] > 0.16) v = 1;
                }
            }
            od[i * 4 + 3] = v ? 255 : 0;
        }
        g.putImageData(out, 0, 0);
        return { canvas: c, w, h };
    };

    // 霓虹线稿人用的线：同样只要外轮廓 + 原本的勾线，再加粗一点（替代按亮度梯度找边的 lineArt）
    const inkArt = (img, { crop = [0, 0, 1, 1], height = 900 } = {}) => {
        const read = readCrop(img, crop, height);
        const ink = inkLines(read.c, read.h);
        const c = document.createElement('canvas'); c.width = ink.w; c.height = ink.h;
        const g = c.getContext('2d');
        const r = Math.max(1, Math.round(ink.h / 900));
        [[0, 0], [r, 0], [0, r], [-r, 0], [0, -r]].forEach(([dx, dy]) => g.drawImage(ink.canvas, dx, dy));
        return { canvas: c, w: ink.w, h: ink.h };
    };

    // 画好的对齐线稿（透明底黑线）：按和彩色图一样的裁切读出来
    const lineCrop = (img, { crop = [0, 0, 1, 1], height = 900 } = {}) => {
        // 不走 readCrop：它会清掉不连在主体上的小块，线稿里断开的线会被删
        const sx = crop[0] * img.width, sy = crop[1] * img.height, sw = (crop[2] - crop[0]) * img.width, sh = (crop[3] - crop[1]) * img.height;
        const h = Math.round(height), w = Math.round(h * sw / sh);
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(img, sx, sy, sw, sh, 0, 0, w, h);
        return { canvas: c, w, h };
    };

    // 逐笔描线再上色：先按笔画把线稿一笔笔画出来（笔尖带亮点），再把 plain() 画好的平涂从上往下用软边推出来，线最后退掉。
    // 片头和「前奏太短」时开场的第一镜都用它
    let offs = null;
    const revealCel = (a, b, art, x, y, w, h, draw, fill, plain, { label = true } = {}) => {
        const from = art.lineSrc ? 'line' : 'ink';
        if (!art.trace || art.traceFrom !== from) {
            art.trace = tracePaths(art.lineSrc ? lineCrop(art.lineSrc.img, { crop: art.lineSrc.crop, height: 640 }) : inkLines(art.canvas), { height: 520, minLen: 22, keep: 220 });
            art.traceFrom = from;
        }
        const tr = art.trace;
        let pen = null, done = 0;
        if (fill < 1) {
            const pass = (lw, col) => {
                b.strokeStyle = col; b.lineWidth = lw; b.lineJoin = 'round'; b.lineCap = 'round'; b.beginPath();
                let rem = draw * tr.total; done = 0;
                for (let i = 0; i < tr.paths.length && rem > 0; i += 1) {
                    const q = tr.paths[i];
                    b.moveTo(x + q[0] * w, y + q[1] * h);
                    for (let j = 2; j < q.length && rem > 0; j += 2) {
                        const sl = Math.hypot((q[j] - q[j - 2]) * tr.tw, (q[j + 1] - q[j - 1]) * tr.th), u = Math.min(1, rem / Math.max(1e-6, sl));
                        pen = [x + (q[j - 2] + (q[j] - q[j - 2]) * u) * w, y + (q[j - 1] + (q[j + 1] - q[j - 1]) * u) * h];
                        b.lineTo(pen[0], pen[1]); rem -= sl;
                    }
                    if (rem > 0) done = i + 1;
                }
                b.stroke();
            };
            const k = 1 - fill * 0.85;
            pass(4.2, `rgba(65,226,255,${0.16 * k})`); pass(1.5, `rgba(110,232,255,${0.95 * k})`);
            if (pen && draw < 1) {
                const pg = b.createRadialGradient(pen[0], pen[1], 0, pen[0], pen[1], 18); pg.addColorStop(0, 'rgba(255,255,255,1)'); pg.addColorStop(0.3, 'rgba(255,90,155,0.85)'); pg.addColorStop(1, 'rgba(255,90,155,0)');
                b.fillStyle = pg; b.beginPath(); b.arc(pen[0], pen[1], 18, 0, Math.PI * 2); b.fill();
            }
            if (label) {
                // 放右上，左上会被信息卡挡住
                hud.label(a, `[portrait][style=NV-01, layers=${tr.paths.length}]`, x + w - 12, y + 14, { size: 10, align: 'right', colour: 'rgba(65,226,255,0.75)' });
                hud.label(a, `trace :: ${done}/${tr.paths.length} strokes  //  fill ${Math.round(fill * 100)}%`, x + w - 12, y + 28, { size: 10, align: 'right', colour: 'rgba(65,226,255,0.55)' });
            }
        }
        if (fill <= 0) return;
        if (fill >= 1) { plain(a, b); return; }
        const oc = offs || (offs = [document.createElement('canvas'), document.createElement('canvas')]);
        const W = a.canvas.width, H = a.canvas.height;
        const ox = oc.map((cv) => { if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; } const g = cv.getContext('2d'); g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, W, H); g.setTransform(a.getTransform()); return g; });
        plain(ox[0], ox[1]);
        const band = h * 0.22, yF = y - band + (h + band * 2) * fill;
        ox.forEach((g, i) => {
            const gr = g.createLinearGradient(0, yF - band, 0, yF); gr.addColorStop(0, 'rgba(0,0,0,1)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
            g.globalCompositeOperation = 'destination-in'; g.fillStyle = gr; g.fillRect(-1e4, -1e4, 2e4, 2e4); g.globalCompositeOperation = 'source-over';
            const dst = i ? b : a; dst.save(); dst.setTransform(1, 0, 0, 1, 0, 0); dst.drawImage(oc[i], 0, 0); dst.restore();
        });
    };

    // 边缘磨平：模糊几遍再收成硬边（像剪纸一样干净，发丝缝里的碎点被并掉）
    const smoothAlpha = (alpha, w, h, passes) => {
        let a = alpha;
        for (let i = 0; i < passes; i += 1) a = blur3(a, w, h);
        for (let i = 0; i < a.length; i += 1) { const k = Math.min(1, Math.max(0, (a[i] - 0.38) / 0.24)); a[i] = k * k * (3 - 2 * k); }
        return a;
    };

    // 纯色剪影：去过杂色、磨过边的透明度
    const silhouette = (img, colour = '#000', { crop = [0, 0, 1, 1], height = 900 } = {}) => {
        const read = readCrop(img, crop, height);
        const { c, g, w, h } = read;
        const alpha = smoothAlpha(read.alpha, w, h, Math.max(2, Math.round(h / 700)));
        const [r, gg, b] = hexRgb(colour).map(v => Math.round(v * 255));
        const out = g.createImageData(w, h);
        const d = out.data;
        for (let i = 0, k = 0; i < alpha.length; i += 1, k += 4) {
            d[k] = r; d[k + 1] = gg; d[k + 2] = b; d[k + 3] = Math.round(alpha[i] * 255);
        }
        g.putImageData(out, 0, 0);
        return { canvas: c, w, h };
    };

    // 平涂：把立绘压成十几块干净的色块（k-means 取色 + 3×3 众数滤掉碎点），像动画赛璐珞那样只剩 2–3 阶明暗。
    // 返回 { canvas（平涂）、glow（同形状的白色，给外发光用）、w、h }
    const celArt = (img, { crop = [0, 0, 1, 1], height = 900, colours = 18, lift = 0.06, sat = 1.32, contrast = 1.1, clean = false } = {}) => {
        const read = readCrop(img, crop, height);
        const { c, g, w, h, src } = read;
        const alpha = smoothAlpha(read.alpha, w, h, 1);
        const n = w * h;
        if (clean) {
            // 专门画好的平涂插画：不再做 k-means 减色（会把细微过渡压成碎点），只做保边去噪 + 磨边
            let cur = new Float32Array(n * 3);
            for (let i = 0; i < n; i += 1) { cur[i * 3] = src[i * 4]; cur[i * 3 + 1] = src[i * 4 + 1]; cur[i * 3 + 2] = src[i * 4 + 2]; }
            const T2 = 26 * 26;
            for (let pass = 0; pass < 3; pass += 1) {
                const nx = new Float32Array(n * 3);
                for (let y = 0; y < h; y += 1) {
                    for (let x = 0; x < w; x += 1) {
                        const i = y * w + x, r0 = cur[i * 3], g0 = cur[i * 3 + 1], b0 = cur[i * 3 + 2];
                        let sr = 0, sg = 0, sb = 0, sw = 0;
                        for (let dy = -1; dy <= 1; dy += 1) {
                            const yy = y + dy; if (yy < 0 || yy >= h) continue;
                            for (let dx = -1; dx <= 1; dx += 1) {
                                const xx = x + dx; if (xx < 0 || xx >= w) continue;
                                const j = (yy * w + xx) * 3, dr = cur[j] - r0, dg = cur[j + 1] - g0, db = cur[j + 2] - b0;
                                if (dr * dr + dg * dg + db * db > T2 || alpha[yy * w + xx] < 0.5) continue;
                                sr += cur[j]; sg += cur[j + 1]; sb += cur[j + 2]; sw += 1;
                            }
                        }
                        if (sw) { nx[i * 3] = sr / sw; nx[i * 3 + 1] = sg / sw; nx[i * 3 + 2] = sb / sw; } else { nx[i * 3] = r0; nx[i * 3 + 1] = g0; nx[i * 3 + 2] = b0; }
                    }
                }
                cur = nx;
            }
            const out = g.createImageData(w, h), d = out.data;
            for (let i = 0; i < n; i += 1) {
                const k = i * 4, r = cur[i * 3], gg = cur[i * 3 + 1], b = cur[i * 3 + 2], l = 0.3 * r + 0.59 * gg + 0.11 * b;
                const f = v => Math.min(255, Math.max(0, l + (v - l) * 1.06));
                d[k] = f(r); d[k + 1] = f(gg); d[k + 2] = f(b); d[k + 3] = alpha[i] < 0.04 ? 0 : Math.round(alpha[i] * 255);
            }
            g.putImageData(out, 0, 0);
            return haloOf(c, w, h);
        }
        // 取样做 k-means（RGB，按亮度加权一点）
        const R = rng(7);
        const sample = [];
        for (let i = 0; i < 24000; i += 1) {
            const k = Math.floor(R() * n);
            if (alpha[k] > 0.5) sample.push([src[k * 4], src[k * 4 + 1], src[k * 4 + 2]]);
        }
        const K = Math.min(colours, Math.max(1, sample.length));
        const cent = [];
        for (let i = 0; i < K; i += 1) cent.push(sample[Math.floor(i / K * sample.length)].slice());
        const near = (r, gg, b) => {
            let best = 0, bd = Infinity;
            for (let j = 0; j < cent.length; j += 1) {
                const q = cent[j];
                const d = (r - q[0]) ** 2 * 0.3 + (gg - q[1]) ** 2 * 0.59 + (b - q[2]) ** 2 * 0.11;
                if (d < bd) { bd = d; best = j; }
            }
            return best;
        };
        for (let it = 0; it < 8; it += 1) {
            const acc = cent.map(() => [0, 0, 0, 0]);
            sample.forEach(([r, gg, b]) => { const j = near(r, gg, b); const a = acc[j]; a[0] += r; a[1] += gg; a[2] += b; a[3] += 1; });
            acc.forEach((a, j) => { if (a[3]) cent[j] = [a[0] / a[3], a[1] / a[3], a[2] / a[3]]; });
        }
        // 每像素归到最近的色
        const lab = new Uint8Array(n);
        for (let i = 0; i < n; i += 1) lab[i] = alpha[i] > 0 ? near(src[i * 4], src[i * 4 + 1], src[i * 4 + 2]) : 255;
        // 众数滤波两遍：去掉孤立的碎色点
        const vote = new Uint16Array(K);
        for (let pass = 0; pass < 2; pass += 1) {
            const prev = lab.slice();
            for (let y = 1; y < h - 1; y += 1) {
                for (let x = 1; x < w - 1; x += 1) {
                    const i = y * w + x;
                    if (prev[i] === 255) continue;
                    vote.fill(0);
                    let best = prev[i], bv = 0;
                    for (let dy = -1; dy <= 1; dy += 1) for (let dx = -1; dx <= 1; dx += 1) {
                        const v = prev[i + dy * w + dx];
                        if (v !== 255) { vote[v] += (dx || dy) ? 1 : 2; if (vote[v] > bv) { bv = vote[v]; best = v; } }
                    }
                    lab[i] = best;
                }
            }
        }
        // 调色：稍微提亮、加饱和，暗部不发黑
        const pal = cent.map(([r, gg, b]) => {
            const l = 0.3 * r + 0.59 * gg + 0.11 * b;
            const mix = v => Math.min(255, Math.max(0, l + (v - l) * sat));
            // 轻微加对比：亮色更亮、暗线更深，接近平涂插画的利落感
            const con = v => Math.min(255, Math.max(0, 128 + (v - 128) * contrast));
            return [mix(r), mix(gg), mix(b)].map(v => con(v + (255 - v) * lift));
        });
        const out = g.createImageData(w, h);
        const d = out.data;
        for (let i = 0; i < n; i += 1) {
            const k = i * 4;
            if (lab[i] === 255) { d[k + 3] = 0; continue; }
            const p = pal[lab[i]];
            d[k] = p[0]; d[k + 1] = p[1]; d[k + 2] = p[2]; d[k + 3] = Math.round(alpha[i] * 255);
        }
        g.putImageData(out, 0, 0);
        return haloOf(c, w, h);
    };
    const haloOf = (c, w, h) => {
        // 发光用的白色同形
        const gc = document.createElement('canvas');
        gc.width = w; gc.height = h;
        const gg2 = gc.getContext('2d');
        gg2.drawImage(c, 0, 0);
        gg2.globalCompositeOperation = 'source-in';
        gg2.fillStyle = '#fff';
        gg2.fillRect(0, 0, w, h);
        // 外发光：模糊过的白色同形，四周留边（pad 是按高的比例）
        const pad = Math.round(h * 0.06);
        const hc = document.createElement('canvas');
        hc.width = w + pad * 2; hc.height = h + pad * 2;
        const hg = hc.getContext('2d');
        hg.filter = `blur(${Math.round(h * 0.02)}px)`;
        hg.drawImage(gc, pad, pad);
        hg.filter = 'none';
        return { canvas: c, glow: gc, halo: hc, pad, w, h };
    };

    // 给白色线稿上色（渐变），返回新画布
    const tintCanvas = (srcCanvas, stops, angle = Math.PI / 2) => {
        const c = document.createElement('canvas');
        c.width = srcCanvas.width; c.height = srcCanvas.height;
        const g = c.getContext('2d');
        g.drawImage(srcCanvas, 0, 0);
        g.globalCompositeOperation = 'source-in';
        const L = Math.max(c.width, c.height);
        const cx = c.width / 2, cy = c.height / 2;
        const grad = g.createLinearGradient(cx - Math.cos(angle) * L / 2, cy - Math.sin(angle) * L / 2, cx + Math.cos(angle) * L / 2, cy + Math.sin(angle) * L / 2);
        stops.forEach(([o, col]) => grad.addColorStop(o, col));
        g.fillStyle = grad;
        g.fillRect(0, 0, c.width, c.height);
        return c;
    };

    /* ───────────── HUD 小件（Canvas2D，逻辑像素） ───────────── */

    const timecode = (t) => {
        const s = Math.max(0, t);
        const m = Math.floor(s / 60), sec = Math.floor(s % 60), fr = Math.floor((s % 1) * 24);
        return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}:${String(fr).padStart(2, '0')}`;
    };
    const hud = Object.freeze({
        cropMarks(c, W, H, { inset = 36, len = 18, colour = rgba('bone', 0.45), width = 1 } = {}) {
            c.save(); c.strokeStyle = colour; c.lineWidth = width; c.beginPath();
            [[inset, inset, 1, 1], [W - inset, inset, -1, 1], [inset, H - inset, 1, -1], [W - inset, H - inset, -1, -1]].forEach(([x, y, dx, dy]) => {
                c.moveTo(x, y + dy * len); c.lineTo(x, y); c.lineTo(x + dx * len, y);
            });
            c.stroke(); c.restore();
        },
        cross(c, x, y, r = 6, colour = rgba('bone', 0.5)) {
            c.save(); c.strokeStyle = colour; c.lineWidth = 1; c.beginPath();
            c.moveTo(x - r, y); c.lineTo(x + r, y); c.moveTo(x, y - r); c.lineTo(x, y + r); c.stroke(); c.restore();
        },
        label(c, text, x, y, { size = 13, colour = rgba('bone', 0.6), family = 'mono', weight = 400, align = 'left', track = 0.08 } = {}) {
            c.save(); c.font = font(family, size, weight); c.fillStyle = colour; c.textAlign = align;
            if ('letterSpacing' in c) c.letterSpacing = `${size * track}px`;
            c.fillText(text, x, y); c.restore();
        },
        rule(c, x0, y, x1, colour = rgba('bone', 0.25), width = 1) {
            c.save(); c.strokeStyle = colour; c.lineWidth = width; c.beginPath(); c.moveTo(x0, y); c.lineTo(x1, y); c.stroke(); c.restore();
        },
        ticks(c, x0, y, x1, n, h = 6, colour = rgba('bone', 0.3)) {
            c.save(); c.strokeStyle = colour; c.lineWidth = 1; c.beginPath();
            for (let i = 0; i <= n; i += 1) { const x = x0 + (x1 - x0) * i / n; c.moveTo(x, y); c.lineTo(x, y - (i % 5 === 0 ? h * 1.8 : h)); }
            c.stroke(); c.restore();
        },
        barcode(c, x, y, w, h, seed, colour = rgba('bone', 0.55)) {
            const r = rng(seed); c.save(); c.fillStyle = colour; let px = x;
            while (px < x + w) { const bw = 1 + Math.floor(r() * 3); if (r() > 0.35) c.fillRect(px, y, bw, h); px += bw + 1 + Math.floor(r() * 2); }
            c.restore();
        },
        timecode
    });

    /* ───────────── 文字工具 ───────────── */

    // 字号自适应：让 text 宽不超过 maxW
    const fit = (c, text, family, weight, maxW, maxSize, minSize = 12, style = '') => {
        let px = maxSize;
        c.font = font(family, px, weight, style);
        const w = c.measureText(text).width;
        if (w > maxW) px = Math.max(minSize, px * maxW / w);
        return px;
    };
    // 按词断行（中文按字），返回行数组
    const wrap = (c, text, maxW) => {
        const tokens = wordSeg ? [...wordSeg.segment(text)].map(x => x.segment) : Array.from(text);
        const lines = [];
        let cur = '';
        for (const tk of tokens) {
            const next = cur + tk;
            if (cur && c.measureText(next.trimEnd()).width > maxW) { lines.push(cur.trimEnd()); cur = tk.trimStart(); }
            else cur = next;
        }
        if (cur.trim()) lines.push(cur.trimEnd());
        return lines;
    };

    global.MusicStageMvEngine = Object.freeze({
        createEngine, LOGICAL_H, PALETTE, FONTS, rgba, linear, hexRgb, font,
        clamp, lerp, smooth, ease, prog, hash, hashStr, rng, frameIdx,
        graphemes, isLatin, readable, wordsOf, fit, wrap,
        lineArt, inkArt, lineCrop, tracePaths, revealCel, live, liveDraw, blink, eyesFor, breath, silhouette, cleanAlpha, celArt, tintCanvas, hud, timecode
    });
})(window);
