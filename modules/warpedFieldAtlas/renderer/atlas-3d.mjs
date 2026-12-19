// 仅在全景首次切到三维时载入。数据、选择与帧调度归 mountAtlas 所有。
// 严格从本地 vendor/three.module.js (r166) 导入 Three.js，不发起任何外部请求。
import * as THREE from '../../../vendor/three.module.js';
import { buildLayout, createPicker } from './layout-3d.mjs';
import { buildExploreLayout } from './explore-3d.mjs';
import { createCameraController, ZOOM_MIN, ZOOM_MAX, clamp } from './flight-3d.mjs';
import { createHud3D } from './hud-3d.mjs';

const SCIENCE_HOME = { center: [0, 0, 0], zoom: 1, yaw: -0.38, pitch: 0.32 };
const EXPLORE_HOME = { center: [0, 0, 0], zoom: 1, yaw: 0, pitch: 0.16 };

// 哈勃深空天体光谱色板（暗色星海：冰晶青、星云紫、暖琥珀、天狼星蓝、玫瑰星云、月光青碧等）
const EXPLORE_DARK_HUES = [
    '#78e0d9', '#d8aef8', '#f2bd7e', '#82b4ff', '#f3a5c0', '#7ed4fc',
    '#b0c6ff', '#98dfb8', '#c4adfc', '#8bc8ee', '#f6ca98', '#9bc2fc',
    '#8fd9df', '#ddaace', '#86ddb3', '#9eb8fd', '#b8a2f6', '#9fcdfd',
    '#bde0a8', '#84d5e6', '#f4be84', '#d8addb', '#8bd1f7', '#a8bcff',
    '#a8d6b2', '#eac593',
];

// 浅色主题星图矿物色板（在浅色/羊皮纸背景上保持通透高对比与星图雅致）
const EXPLORE_LIGHT_HUES = [
    '#147a78', '#6b429e', '#a8641c', '#2957a8', '#a33c63', '#196f9c',
    '#43579e', '#267854', '#5c46a3', '#236b8e', '#a16b25', '#345ba3',
    '#1f737d', '#824673', '#1f7a52', '#3952a3', '#5a4399', '#206b9e',
    '#4c7a36', '#1c7285', '#a36120', '#7a4580', '#216996', '#3d529c',
    '#34734d', '#946726',
];

export function groupTint(index, light, explore = false) {
    if (index == null || index < 0) return light ? '#566478' : '#96adc8';
    if (explore) {
        const pal = light ? EXPLORE_LIGHT_HUES : EXPLORE_DARK_HUES;
        return pal[index % pal.length];
    }
    const hue = Math.round((174 + index * 137.508) % 360);
    return light ? `hsl(${hue}, 66%, 29%)` : `hsl(${hue}, 72%, 71%)`;
}

function normalizedCommunityArray(field) {
    const G = Array.isArray(field.groups) ? field.groups.length : 0;
    const raw = field.group || [];
    const out = new Float32Array(field.count);
    for (let i = 0; i < field.count; i++) {
        const g = raw[i];
        out[i] = Number.isInteger(g) && g >= 0 && g < G ? g : -1;
    }
    return out;
}

// 科学对照点云：保持 Phase 1 清晰圆点与精确 12 圈球面螺旋，关闭所有装饰层。
function createScienceCloud(field, layout) {
    const geometry = new THREE.BufferGeometry();
    geometry.setIndex(new THREE.BufferAttribute(layout.indices, 1));
    geometry.setAttribute('position', new THREE.BufferAttribute(layout.xyz, 3));
    geometry.setAttribute('tint', new THREE.BufferAttribute(new Uint8Array(layout.xyz.length), 3, true));
    geometry.setAttribute('community', new THREE.BufferAttribute(normalizedCommunityArray(field), 1));
    const material = new THREE.ShaderMaterial({
        transparent: true, depthTest: false, depthWrite: false,
        uniforms: { pixels: { value: 1 }, focus: { value: -2 }, dim: { value: 1 } },
        vertexShader: `
            attribute vec3 tint;
            attribute float community;
            uniform float pixels, focus, dim;
            varying vec4 shade;
            void main() {
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
                float front = clamp(0.5 - 2.0 * gl_Position.z, 0.0, 1.0);
                float strength = (focus < -1.5 || abs(focus - community) < 0.25) ? 1.0 : 0.12;
                gl_PointSize = max(1.5, pixels * (0.70 + 0.55 * front));
                shade = vec4(tint, (0.29 + 0.71 * front) * strength * dim);
            }`,
        fragmentShader: `
            varying vec4 shade;
            void main() {
                float d = length(gl_PointCoord - 0.5);
                gl_FragColor = vec4(shade.rgb, shade.a * (1.0 - smoothstep(0.30, 0.5, d)));
                #include <colorspace_fragment>
            }`,
    });
    return new THREE.Points(geometry, material);
}

// Mnemosyne 深空探索点云：
// 暗色主题启用 AdditiveBlending，密集星核自动燃起炽白高光，亮星呈暖白核心 + 微星芒 + 径向光晕；
// 浅色主题自动切回 NormalBlending，保持高对比星图色点。
function createExploreCloud(field, layout) {
    const geometry = new THREE.BufferGeometry();
    geometry.setIndex(new THREE.BufferAttribute(layout.indices, 1));
    geometry.setAttribute('position', new THREE.BufferAttribute(layout.xyz, 3));
    geometry.setAttribute('tint', new THREE.BufferAttribute(new Uint8Array(layout.xyz.length), 3, true));
    geometry.setAttribute('community', new THREE.BufferAttribute(normalizedCommunityArray(field), 1));
    geometry.setAttribute('sector', new THREE.BufferAttribute(new Float32Array(layout.nodeSector), 1));
    geometry.setAttribute('salience', new THREE.BufferAttribute(layout.salience, 1));
    const material = new THREE.ShaderMaterial({
        transparent: true,
        depthTest: false,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        uniforms: {
            pixels: { value: 1 },
            focusGroup: { value: -2 },
            focusSector: { value: -1 },
            dim: { value: 1 },
            zoom: { value: 1 },
            lightTheme: { value: 0 },
        },
        vertexShader: `
            attribute vec3 tint;
            attribute float community;
            attribute float sector;
            attribute float salience;
            uniform float pixels, focusGroup, focusSector, dim, zoom, lightTheme;
            varying vec3 vTint;
            varying float vAlpha;
            varying float vSalience;
            varying float vLight;
            varying float vDetail;
            void main() {
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
                float front = clamp(0.62 - 1.35 * gl_Position.z, 0.22, 1.0);
                bool inGroup = (focusGroup < -1.5 || abs(focusGroup - community) < 0.25);
                bool inSector = (focusSector < 0.0 || abs(focusSector - sector) < 0.25);
                float strength = inGroup ? (inSector ? 1.0 : 0.36) : 0.16;
                float detail = clamp((zoom - 1.35) / 4.8, 0.0, 1.0);
                // 拉开真实星等跨度：全景细密透色、不死白过曝，拉近至单星层后展现璀璨暖白核与微星芒
                float mag = pow(salience, 1.75);
                float sizeBoost = 0.40 + 0.34 * front + mag * (1.75 + 1.65 * detail);
                gl_PointSize = clamp(pixels * sizeBoost, 1.4, 34.0);
                vTint = tint;
                float baseA = lightTheme > 0.5
                    ? (0.28 + 0.36 * front + 0.34 * salience)
                    : (0.075 + 0.14 * front + 0.44 * mag + 0.24 * detail);
                vAlpha = clamp(baseA * strength * dim, 0.015, 0.95);
                vSalience = salience;
                vLight = lightTheme;
                vDetail = detail;
            }`,
        fragmentShader: `
            varying vec3 vTint;
            varying float vAlpha;
            varying float vSalience;
            varying float vLight;
            varying float vDetail;
            void main() {
                vec2 uv = (gl_PointCoord - 0.5) * 2.0;
                float d = length(uv);
                if (d > 1.0) discard;
                float core = exp(-d * d * 26.0);
                float innerHalo = exp(-d * d * 6.8);
                float outerHalo = exp(-d * d * 2.6) * (1.0 - smoothstep(0.45, 1.0, d));
                if (vLight > 0.5) {
                    float a = (0.92 * core + 0.42 * innerHalo + 0.14 * outerHalo) * vAlpha;
                    vec3 col = mix(vTint, vTint * 0.68, core * 0.4);
                    gl_FragColor = vec4(col, clamp(a, 0.0, 1.0));
                } else {
                    // 高星等恒星带极柔和的十字微星芒
                    float spike = (exp(-abs(uv.x) * 14.0) * exp(-abs(uv.y) * 3.8)
                                 + exp(-abs(uv.y) * 14.0) * exp(-abs(uv.x) * 3.8))
                                 * smoothstep(0.64, 0.95, vSalience) * (0.12 + 0.18 * vDetail);
                    float glow = core * 1.05 + innerHalo * 0.42 + outerHalo * 0.18 + spike;
                    vec3 hotCore = mix(vTint, vec3(1.0, 0.985, 0.94), clamp(core * (0.36 + 0.44 * vSalience + 0.15 * vDetail) + spike * 0.45, 0.0, 1.0));
                    gl_FragColor = vec4(hotCore, clamp(glow * vAlpha, 0.0, 1.0));
                }
                #include <colorspace_fragment>
            }`,
    });
    return new THREE.Points(geometry, material);
}

// 星系核球璀璨核心 + 旋涡星云柔光层（仅探索模式装饰层，绝不进入拾取索引）。
function createNebulaLayer(exploreLayout) {
    const G = exploreLayout.galaxies.length;
    const positions = new Float32Array(G * 3);
    const tints = new Float32Array(G * 3);
    const radii = new Float32Array(G);
    const groups = new Float32Array(G);
    const tilts = new Float32Array(G);
    for (let k = 0; k < G; k++) {
        const g = exploreLayout.galaxies[k];
        positions.set(g.center, k * 3);
        radii[k] = g.envelope;
        groups[k] = g.groupIndex;
        tilts[k] = g.tilt || 0;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('tint', new THREE.BufferAttribute(tints, 3));
    geometry.setAttribute('radius', new THREE.BufferAttribute(radii, 1));
    geometry.setAttribute('community', new THREE.BufferAttribute(groups, 1));
    geometry.setAttribute('tilt', new THREE.BufferAttribute(tilts, 1));
    const material = new THREE.ShaderMaterial({
        transparent: true,
        depthTest: false,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        uniforms: {
            scalePx: { value: 200 },
            fade: { value: 1 },
            focusGroup: { value: -2 },
            lightTheme: { value: 0 },
        },
        vertexShader: `
            attribute vec3 tint;
            attribute float radius;
            attribute float community;
            attribute float tilt;
            uniform float scalePx, fade, focusGroup, lightTheme;
            varying vec3 vTint;
            varying float vAlpha;
            varying float vTilt;
            varying float vLight;
            void main() {
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
                float strength = (focusGroup < -1.5 || abs(focusGroup - community) < 0.25) ? 1.0 : 0.22;
                gl_PointSize = clamp(radius * scalePx * 3.3, 40.0, 360.0);
                vTint = tint;
                vAlpha = fade * strength * (lightTheme > 0.5 ? 0.12 : 0.34);
                vTilt = tilt;
                vLight = lightTheme;
            }`,
        fragmentShader: `
            varying vec3 vTint;
            varying float vAlpha;
            varying float vTilt;
            varying float vLight;
            void main() {
                vec2 p = (gl_PointCoord - 0.5) * 2.0;
                float c = cos(vTilt), s = sin(vTilt);
                vec2 q = vec2(p.x * c - p.y * s, (p.x * s + p.y * c) * 1.38);
                float d = length(q);
                if (d > 1.0) discard;
                float angle = atan(q.y, q.x);
                float swirl = 0.84 + 0.16 * cos(2.0 * angle - d * 4.8);
                float fadeEdge = pow(max(0.0, 1.0 - d), 1.85);
                float cloud = exp(-d * d * 4.2) * swirl * fadeEdge;
                float bulge = exp(-d * d * 20.0) * fadeEdge;
                float nucleus = exp(-d * d * 80.0);
                if (vLight > 0.5) {
                    float a = (cloud * 0.45 + bulge * 0.52) * vAlpha;
                    gl_FragColor = vec4(vTint, clamp(a, 0.0, 1.0));
                } else {
                    vec3 col = mix(vTint, vec3(1.0, 0.98, 0.92), clamp(bulge * 0.35 + nucleus * 0.82, 0.0, 1.0));
                    float a = (cloud * 0.38 + bulge * 0.58 + nucleus * 0.92) * vAlpha;
                    gl_FragColor = vec4(col, clamp(a, 0.0, 1.0));
                }
                #include <colorspace_fragment>
            }`,
    });
    const points = new THREE.Points(geometry, material);
    points.renderOrder = -2;
    return points;
}

// 远景深空银河微尘星（1600 颗确定性微星，仅探索模式装饰层，绝不进入拾取索引）。
function createDustLayer(outer) {
    const N = 1600;
    const positions = new Float32Array(N * 3);
    const sizes = new Float32Array(N);
    const tints = new Float32Array(N * 3);
    const alphas = new Float32Array(N);
    let seed = 17041;
    const next = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
    const starCols = [
        new THREE.Color('#a4c2eb'),
        new THREE.Color('#d2ebff'),
        new THREE.Color('#fff2dc'),
        new THREE.Color('#b6b9eb'),
    ];
    for (let i = 0; i < N; i++) {
        const u = next() * 2 - 1;
        const theta = next() * Math.PI * 2;
        const rad = outer * (0.65 + 1.55 * Math.cbrt(next()));
        const s = Math.sqrt(Math.max(0, 1 - u * u));
        positions[3 * i] = rad * s * Math.cos(theta) * 1.25;
        positions[3 * i + 1] = rad * u * 0.95;
        positions[3 * i + 2] = rad * s * Math.sin(theta);
        const mag = Math.pow(next(), 4.2);
        sizes[i] = 1.0 + mag * 3.2;
        alphas[i] = 0.08 + next() * 0.28 + mag * 0.36;
        starCols[i % starCols.length].toArray(tints, 3 * i);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('size', new THREE.BufferAttribute(sizes, 1));
    geometry.setAttribute('tint', new THREE.BufferAttribute(tints, 3));
    geometry.setAttribute('alpha', new THREE.BufferAttribute(alphas, 1));
    const material = new THREE.ShaderMaterial({
        transparent: true,
        depthTest: false,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        uniforms: {
            ratio: { value: 1 },
            opacity: { value: 0.72 },
            lightTheme: { value: 0 },
            lightTint: { value: new THREE.Color('#6b7b92') },
        },
        vertexShader: `
            attribute float size;
            attribute vec3 tint;
            attribute float alpha;
            uniform float ratio;
            varying vec3 vTint;
            varying float vAlpha;
            void main() {
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
                gl_PointSize = size * ratio;
                vTint = tint;
                vAlpha = alpha;
            }`,
        fragmentShader: `
            uniform float opacity, lightTheme;
            uniform vec3 lightTint;
            varying vec3 vTint;
            varying float vAlpha;
            void main() {
                float d = length(gl_PointCoord - 0.5) * 2.0;
                if (d > 1.0) discard;
                float g = exp(-d * d * 7.5);
                vec3 col = lightTheme > 0.5 ? lightTint : vTint;
                gl_FragColor = vec4(col, g * vAlpha * opacity);
                #include <colorspace_fragment>
            }`,
    });
    const points = new THREE.Points(geometry, material);
    points.renderOrder = -3;
    return points;
}

// 单个（场 × 子模式）渲染视图实例，保持 scene.children 前两项恒为 [cloud, lines]。
function createModeView(field, reach, submode) {
    const isExplore = submode === 'explore';
    const layout = isExplore ? buildExploreLayout(field) : buildLayout(field);
    const extent = layout.outer || 1;
    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 12 * extent);
    camera.position.z = 6 * extent;

    const cloud = isExplore ? createExploreCloud(field, layout) : createScienceCloud(field, layout);
    const lines = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({
        vertexColors: true, transparent: true, depthTest: false, depthWrite: false,
    }));
    const ends = new THREE.Points(lines.geometry, new THREE.PointsMaterial({
        size: 5.5, sizeAttenuation: false, transparent: true, depthTest: false, depthWrite: false,
    }));
    lines.renderOrder = 1;
    ends.renderOrder = 2;
    lines.visible = ends.visible = false;
    scene.add(cloud, lines, ends);

    let nebula = null;
    let dust = null;
    let bgScene = null;
    let bgCamera = null;
    if (isExplore) {
        nebula = createNebulaLayer(layout);
        dust = createDustLayer(extent);
        scene.add(nebula);
        // 远景微尘放进独立背景场景：随镜头旋转但几乎不随 center/zoom 缩放移走，拉近单星层仍保持浩瀚深空视差
        bgScene = new THREE.Scene();
        bgCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 12 * extent);
        bgCamera.position.z = 6 * extent;
        bgScene.add(dust);
    }

    const picker = createPicker(layout, reach);
    const controller = createCameraController(isExplore ? EXPLORE_HOME : SCIENCE_HOME, { extent });
    const clip = new THREE.Matrix4();
    const centerVec = new THREE.Vector3();
    const tmpVec = new THREE.Vector3();
    const offsetVec = new THREE.Vector3();
    const invQuat = new THREE.Quaternion();

    let theme = null;
    let edgeKey = null;
    let scale = 1;

    function syncSceneFromPose() {
        const pose = controller.pose();
        scene.rotation.set(pose.pitch, pose.yaw, 0);
        centerVec.fromArray(pose.center);
        scene.position.copy(centerVec).applyQuaternion(scene.quaternion).negate();
        return pose;
    }

    function paint(color) {
        const G = field.groups.length;
        const palR = new Uint8Array(G);
        const palG = new Uint8Array(G);
        const palB = new Uint8Array(G);
        const tmpCol = new THREE.Color();
        for (let g = 0; g < G; g++) {
            tmpCol.set(groupTint(g, color.light, isExplore));
            palR[g] = Math.round(tmpCol.r * 255);
            palG[g] = Math.round(tmpCol.g * 255);
            palB[g] = Math.round(tmpCol.b * 255);
        }
        tmpCol.set(groupTint(-1, color.light, isExplore));
        const nr = Math.round(tmpCol.r * 255);
        const ng = Math.round(tmpCol.g * 255);
        const nb = Math.round(tmpCol.b * 255);

        const tint = cloud.geometry.attributes.tint;
        const arr = tint.array;
        const rawGroup = field.group;
        const idxList = layout.indices;
        for (let k = 0, len = idxList.length; k < len; k++) {
            const i = idxList[k];
            const g = rawGroup[i];
            const j = i * 3;
            if (g >= 0 && g < G) {
                arr[j] = palR[g];
                arr[j + 1] = palG[g];
                arr[j + 2] = palB[g];
            } else {
                arr[j] = nr;
                arr[j + 1] = ng;
                arr[j + 2] = nb;
            }
        }
        tint.needsUpdate = true;

        if (isExplore) {
            const targetBlend = color.light ? THREE.NormalBlending : THREE.AdditiveBlending;
            if (cloud.material.blending !== targetBlend) {
                cloud.material.blending = targetBlend;
                cloud.material.needsUpdate = true;
            }
            if (nebula) {
                if (nebula.material.blending !== targetBlend) {
                    nebula.material.blending = targetBlend;
                    nebula.material.needsUpdate = true;
                }
                const nt = nebula.geometry.attributes.tint;
                const na = nt.array;
                layout.galaxies.forEach((gal, k) => {
                    const g = gal.groupIndex;
                    const j = k * 3;
                    if (g >= 0 && g < G) {
                        na[j] = palR[g] / 255;
                        na[j + 1] = palG[g] / 255;
                        na[j + 2] = palB[g] / 255;
                    } else {
                        na[j] = nr / 255;
                        na[j + 1] = ng / 255;
                        na[j + 2] = nb / 255;
                    }
                });
                nt.needsUpdate = true;
            }
            if (dust) {
                if (dust.material.blending !== targetBlend) {
                    dust.material.blending = targetBlend;
                    dust.material.needsUpdate = true;
                }
                dust.material.uniforms.lightTheme.value = color.light ? 1 : 0;
                dust.material.uniforms.lightTint.value.set(color.text2);
                dust.material.uniforms.opacity.value = color.light ? 0.22 : 0.78;
            }
        }
        theme = color;
    }

    // 真实关系连线（仅确认选中节点后绘制；区分 River 暖金共现、跨星系玫瑰虫洞、普通导航边）。
    function connect({ picked, links, river, preview, color, lensActive }) {
        if (edgeKey?.links !== links || edgeKey.picked !== picked || edgeKey.river !== river) {
            const edges = picked != null && layout.valid[picked]
                ? links.filter(link => layout.valid[link.index])
                : [];
            edgeKey = { links, picked, river, edges, preview: undefined, color: null, lensActive: null };
            lines.visible = ends.visible = edges.length > 0;
            lines.geometry.dispose();
            lines.geometry = ends.geometry = new THREE.BufferGeometry();
            if (edges.length) {
                const positions = new Float32Array(edges.length * 6);
                const start = layout.xyz.subarray(3 * picked, 3 * picked + 3);
                edges.forEach(({ index }, k) => {
                    positions.set(start, k * 6);
                    positions.set(layout.xyz.subarray(3 * index, 3 * index + 3), k * 6 + 3);
                });
                lines.geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
                lines.geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(edges.length * 8), 4));
            }
        }
        cloud.material.uniforms.dim.value = (lines.visible ? (isExplore ? 0.48 : 0.30) : 1) * (lensActive ? 0.36 : 1);
        if (!lines.visible) return;
        if (edgeKey.preview === preview && edgeKey.color === color && edgeKey.lensActive === lensActive) return;
        edgeKey.preview = preview;
        edgeKey.color = color;
        edgeKey.lensActive = lensActive;

        const colors = lines.geometry.attributes.color;
        const riverCol = new THREE.Color(isExplore && !color.light ? '#ffdc98' : color.mark);
        const wormholeCol = new THREE.Color(isExplore && !color.light ? '#f2a2d0' : color.terraHi);
        const navCol = new THREE.Color(isExplore && !color.light ? '#8ec8f5' : color.text2);
        const dimFactor = lensActive ? 0.38 : 1;
        ends.material.color.set(river ? riverCol : navCol);

        const pickedGroup = field.group?.[picked];
        edgeKey.edges.forEach((edge, k) => {
            const isWormhole = Boolean(edge.wormhole)
                || (river && pickedGroup != null && field.group?.[edge.index] !== pickedGroup);
            const c = river ? (isWormhole ? wormholeCol : riverCol) : navCol;
            const baseAlpha = river
                ? (isWormhole ? 0.44 + 0.54 * edge.weight : 0.28 + 0.68 * edge.weight)
                : 0.52;
            const lit = (preview == null ? baseAlpha : (preview === edge.index ? 1 : baseAlpha * 0.32)) * dimFactor;
            colors.setXYZW(2 * k, c.r, c.g, c.b, lit);
            colors.setXYZW(2 * k + 1, c.r, c.g, c.b, lit);
        });
        colors.needsUpdate = true;
    }

    function projectWorld(pt, width, height) {
        tmpVec.fromArray(pt).applyMatrix4(clip);
        return {
            x: (1 + tmpVec.x) * width / 2,
            y: (1 - tmpVec.y) * height / 2,
            z: tmpVec.z,
        };
    }

    function zoomForRadius(r, targetFill = 0.56) {
        if (!Number.isFinite(r) || r <= 1e-6) return 3.2;
        return clamp((extent * targetFill) / r, 1.4, 24);
    }

    function zoomAt(dx, dy, factor) {
        controller.cancelFlight();
        const pose = controller.pose();
        const nextZoom = clamp(pose.zoom * factor, ZOOM_MIN, ZOOM_MAX);
        syncSceneFromPose();
        offsetVec.set(dx, -dy, 0).multiplyScalar((1 - pose.zoom / nextZoom) / scale);
        invQuat.copy(scene.quaternion).invert();
        offsetVec.applyQuaternion(invQuat);
        const nextCenter = [
            pose.center[0] + offsetVec.x,
            pose.center[1] + offsetVec.y,
            pose.center[2] + offsetVec.z,
        ];
        scale *= nextZoom / pose.zoom;
        controller.setPose({ ...pose, center: nextCenter, zoom: nextZoom });
    }

    function rotate(dx, dy) {
        controller.cancelFlight();
        const pose = controller.pose();
        controller.setPose({
            ...pose,
            yaw: pose.yaw + dx * 0.008,
            pitch: clamp(pose.pitch + dy * 0.008, -Math.PI / 2, Math.PI / 2),
        });
    }

    function pan(dx, dy) {
        controller.cancelFlight();
        const pose = controller.pose();
        syncSceneFromPose();
        offsetVec.set(-dx / scale, dy / scale, 0);
        invQuat.copy(scene.quaternion).invert();
        offsetVec.applyQuaternion(invQuat);
        controller.setPose({
            ...pose,
            center: [
                pose.center[0] + offsetVec.x,
                pose.center[1] + offsetVec.y,
                pose.center[2] + offsetVec.z,
            ],
        });
    }

    function targetForNode(index, currentZoom) {
        if (!layout.valid[index]) return null;
        const targetZoom = isExplore ? Math.max(8, currentZoom) : Math.max(3.2, currentZoom);
        return {
            center: [layout.xyz[3 * index], layout.xyz[3 * index + 1], layout.xyz[3 * index + 2]],
            zoom: clamp(targetZoom, ZOOM_MIN, ZOOM_MAX),
        };
    }

    function targetForGroup(groupIndex) {
        if (isExplore) {
            const galaxy = layout.galaxyByGroup.get(groupIndex);
            if (!galaxy) return null;
            const z = galaxy.singleSector
                ? Math.max(6.2, zoomForRadius(galaxy.radius, 0.56))
                : clamp(Math.max(2.8, Math.min(4.2, zoomForRadius(galaxy.radius, 0.60))), 2.4, 4.4);
            return { center: galaxy.center.slice(), zoom: z, galaxy };
        }
        const bounds = new THREE.Box3();
        const point = new THREE.Vector3();
        for (const i of layout.indices) {
            if (field.group[i] === groupIndex) bounds.expandByPoint(point.fromArray(layout.xyz, 3 * i));
        }
        if (bounds.isEmpty()) return null;
        const c = new THREE.Vector3();
        bounds.getCenter(c);
        const span = bounds.getSize(point).length();
        const z = clamp((2 * extent) / Math.max(1e-6, span), 1, 16);
        return { center: c.toArray(), zoom: z, galaxy: null };
    }

    function targetForSector(groupIndex, sectorIndex) {
        if (!isExplore) return targetForGroup(groupIndex);
        const galaxy = layout.galaxyByGroup.get(groupIndex);
        const sector = galaxy?.sectors?.[sectorIndex];
        if (!sector) return null;
        const z = clamp(Math.max(6.8, Math.min(12, zoomForRadius(sector.radius, 0.54))), 6.4, 14);
        return { center: sector.center.slice(), zoom: z, galaxy, sector };
    }

    function draw(renderer, options) {
        const { size: { width, height, ratio }, color, focus, focusSector, reducedMotion, lensActive } = options;
        if (theme !== color) paint(color);
        connect({ ...options, lensActive });

        const pose = syncSceneFromPose();
        // 探索模式利用宽屏星野比例（宽边适当舒展），科学模式保持 Phase 1 精确比例
        scale = isExplore
            ? Math.min(width / 2.28, height / 1.56) * pose.zoom / extent
            : Math.min(width, height) * 0.44 * pose.zoom / extent;
        camera.right = width / (2 * scale);
        camera.top = height / (2 * scale);
        camera.left = -camera.right;
        camera.bottom = -camera.top;
        camera.updateProjectionMatrix();

        const density = Math.sqrt(12000 / Math.max(1, layout.indices.length));
        const uniforms = cloud.material.uniforms;
        if (isExplore) {
            uniforms.pixels.value = ratio * clamp(6.6 * Math.min(density, 1.35) * Math.pow(pose.zoom, 0.42), 3.6, 15.5);
            uniforms.focusGroup.value = focus ?? -2;
            uniforms.focusSector.value = focus != null && focusSector != null ? focusSector : -1;
            uniforms.zoom.value = pose.zoom;
            uniforms.lightTheme.value = color.light ? 1 : 0;
            if (nebula) {
                const overviewFade = clamp((3.4 - pose.zoom) / 2.0, 0.06, 1);
                nebula.visible = true;
                nebula.material.uniforms.scalePx.value = scale * ratio;
                nebula.material.uniforms.fade.value = overviewFade * (lensActive ? 0.34 : 1);
                nebula.material.uniforms.focusGroup.value = focus ?? -2;
                nebula.material.uniforms.lightTheme.value = color.light ? 1 : 0;
            }
            if (dust) {
                dust.visible = !reducedMotion;
                dust.material.uniforms.ratio.value = ratio;
            }
        } else {
            uniforms.pixels.value = ratio * Math.min(8, Math.max(2.2, 4.6 * Math.min(density, 1.35) * Math.sqrt(pose.zoom)));
            uniforms.focus.value = focus ?? -2;
        }

        if (bgScene && dust?.visible && typeof renderer.clear === 'function') {
            // 极轻深空视差：仅同步旋转，不跟随平移，缩放仅 8% 对数响应
            const bgZoom = 1 + 0.08 * Math.max(0, Math.log2(pose.zoom));
            const bgScale = Math.min(width / 2.28, height / 1.56) * bgZoom / extent;
            bgCamera.right = width / (2 * bgScale);
            bgCamera.top = height / (2 * bgScale);
            bgCamera.left = -bgCamera.right;
            bgCamera.bottom = -bgCamera.top;
            bgCamera.updateProjectionMatrix();
            bgScene.rotation.set(pose.pitch * 0.85, pose.yaw * 0.85, 0);
            const prevAutoClear = renderer.autoClear;
            renderer.autoClear = false;
            renderer.clear();
            renderer.render(bgScene, bgCamera);
            renderer.render(scene, camera);
            renderer.autoClear = prevAutoClear;
        } else {
            renderer.render(scene, camera);
        }
        clip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(scene.matrixWorld);
        picker.update(clip.elements, width, height);
        return { pose, scale };
    }

    function prewarm(renderer, color) {
        if (theme !== color) paint(color);
        if (typeof renderer.compile === 'function') {
            if (bgScene && bgCamera) renderer.compile(bgScene, bgCamera);
            renderer.compile(scene, camera);
        }
    }

    function dispose() {
        cloud.geometry.dispose();
        cloud.material.dispose();
        lines.geometry.dispose();
        lines.material.dispose();
        ends.material.dispose();
        if (nebula) { nebula.geometry.dispose(); nebula.material.dispose(); }
        if (dust) { dust.geometry.dispose(); dust.material.dispose(); }
    }

    return {
        field,
        submode,
        isExplore,
        layout,
        extent,
        scene,
        picker,
        controller,
        count: layout.indices.length,
        getScale: () => scale,
        draw,
        prewarm,
        zoomAt,
        rotate,
        pan,
        projectWorld,
        targetForNode,
        targetForGroup,
        targetForSector,
        inspect: () => {
            const pose = controller.pose();
            return {
                ...picker.inspect(),
                submode,
                lod: isExplore ? controller.lod() : 2,
                flying: controller.isFlying(),
                history: controller.historyLength(),
                edges: lines.visible ? lines.geometry.attributes.position.count / 2 : 0,
                camera: { scale, zoom: pose.zoom, pitch: pose.pitch, yaw: pose.yaw, center: pose.center.slice() },
            };
        },
        dispose,
    };
}

export function createAtlas3D(stage, callbacks) {
    const {
        reach,
        schedule,
        onPick,
        onNodeConfirm,
        onGalaxyPick,
        onGalaxyAmbiguous,
        onSectorPick,
        onCameraInterrupt,
        onLensHover,
        onLensSelect,
        onLensClose,
        onHoverChange,
        onError,
    } = callbacks;

    const doc = stage.ownerDocument;
    const win = doc.defaultView;
    const canvas = doc.createElement('canvas');
    canvas.className = 'wa-3d';
    canvas.setAttribute('aria-label', '三维全景，拖动旋转，Shift 拖动平移，滚轮缩放，点击查看节点');
    const gl = canvas.getContext('webgl2', { alpha: true, antialias: true });
    if (!gl) throw new Error('WebGL 2 不可用');
    const renderer = new THREE.WebGLRenderer({ canvas, context: gl, alpha: true });
    renderer.debug.onShaderError = () => { throw new Error('三维着色器编译失败'); };
    const hud = createHud3D(stage);
    stage.append(canvas);

    const srHover = doc.createElement('div');
    srHover.className = 'wa-3d-pin wa-3d-hover wa-sr-only';
    srHover.append(doc.createElement('span'));
    srHover.hidden = true;
    stage.append(srHover);

    const events = new win.AbortController();
    const views = new Map();
    let current = null;
    let hover = null;
    let hoverTotal = 0;
    let hoverArea = null;
    let drag = null;
    let size = null;
    let lastOptions = null;
    let renderCount = 0;

    function nowMs() {
        return win.performance ? win.performance.now() : Date.now();
    }

    function getView(field, submode) {
        let pair = views.get(field);
        if (!pair) {
            pair = {};
            views.set(field, pair);
        }
        if (!pair[submode]) {
            pair[submode] = createModeView(field, reach, submode);
        }
        return pair[submode];
    }

    function clearPointer() {
        if (drag && canvas.hasPointerCapture?.(drag.id)) {
            try { canvas.releasePointerCapture(drag.id); } catch (_) {}
        }
        drag = null;
        hover = null;
        hoverTotal = 0;
        hoverArea = null;
        canvas.style.cursor = '';
    }

    function hide() {
        clearPointer();
        current?.controller.pause(nowMs());
        current = null;
        canvas.hidden = true;
        hud.hide();
        srHover.hidden = true;
    }

    function setHoverNode(idx, total = 0) {
        if (idx === hover && total === hoverTotal && hoverArea == null) return;
        hover = idx;
        hoverTotal = total;
        hoverArea = null;
        canvas.style.cursor = idx == null ? '' : 'pointer';
        onHoverChange?.(idx, total);
        schedule();
    }

    function setHoverArea(area) {
        if (area?.type === hoverArea?.type
            && area?.groupIndex === hoverArea?.groupIndex
            && area?.sectorIndex === hoverArea?.sectorIndex
            && hover == null) return;
        hover = null;
        hoverTotal = 0;
        hoverArea = area;
        canvas.style.cursor = area ? 'pointer' : '';
        schedule();
    }

    function coords(event) {
        const rect = canvas.getBoundingClientRect();
        return [event.clientX - rect.left, event.clientY - rect.top];
    }

    function hitGalaxies(x, y) {
        if (!current?.isExplore || !size) return [];
        const scale = current.getScale();
        const hits = [];
        for (const g of current.layout.galaxies) {
            const p = current.projectWorld(g.center, size.width, size.height);
            if (p.x < -60 || p.x > size.width + 60 || p.y < -60 || p.y > size.height + 60 || Math.abs(p.z) > 1.2) continue;
            const r = clamp(g.envelope * scale * 0.92, 16, 86);
            const dist = Math.hypot(p.x - x, p.y - y);
            if (dist <= r) {
                hits.push({ galaxy: g, x: p.x, y: p.y, z: p.z, dist, norm: dist / r, r });
            }
        }
        hits.sort((a, b) => a.norm - b.norm || a.z - b.z || b.galaxy.count - a.galaxy.count);
        return hits;
    }

    function hitSectors(x, y, focusGroup) {
        if (!current?.isExplore || !size) return [];
        const scale = current.getScale();
        const hits = [];
        const list = focusGroup != null && current.layout.galaxyByGroup.has(focusGroup)
            ? [current.layout.galaxyByGroup.get(focusGroup)]
            : current.layout.galaxies;
        for (const g of list) {
            for (const s of g.sectors) {
                const p = current.projectWorld(s.center, size.width, size.height);
                if (p.x < -50 || p.x > size.width + 50 || p.y < -50 || p.y > size.height + 50 || Math.abs(p.z) > 1.2) continue;
                const r = clamp(s.radius * scale * 0.95, 16, 72);
                const dist = Math.hypot(p.x - x, p.y - y);
                if (dist <= r) {
                    hits.push({ galaxy: g, sector: s, x: p.x, y: p.y, z: p.z, dist, norm: dist / r });
                }
            }
        }
        hits.sort((a, b) => a.norm - b.norm || a.z - b.z || a.sector.index - b.sector.index);
        return hits;
    }

    function listen(type, fn, passive = true) {
        canvas.addEventListener(type, fn, { signal: events.signal, passive });
    }

    listen('webglcontextlost', event => {
        event?.preventDefault?.();
        current?.controller.cancelFlight();
        onError(new Error('WebGL 上下文已丢失'));
    }, false);

    listen('pointerdown', event => {
        if (!current || drag || event.button !== 0) return;
        const wasFlying = current.controller.cancelFlight();
        drag = {
            x: event.clientX,
            y: event.clientY,
            id: event.pointerId,
            moved: false,
            shift: Boolean(event.shiftKey),
            wasFlying,
        };
        try { canvas.setPointerCapture(event.pointerId); } catch (_) {}
        if (wasFlying) schedule();
    });

    listen('pointermove', event => {
        if (!current || !size) return;
        const [x, y] = coords(event);
        if (!drag) {
            if (current.controller.isFlying()) return;
            if (lastOptions?.lens?.items?.length) {
                const fanHit = hud.pickFan(x, y);
                onLensHover?.(fanHit ? fanHit.index : null);
                canvas.style.cursor = fanHit ? 'pointer' : 'grab';
                return;
            }
            const labelHit = hud.pickLabel(x, y);
            if (labelHit) {
                if (labelHit.type === 'node') setHoverNode(labelHit.index, 1);
                else if (labelHit.type === 'galaxy') setHoverArea({ type: 'g', groupIndex: labelHit.groupIndex });
                else if (labelHit.type === 'sector') setHoverArea({ type: 'b', groupIndex: labelHit.groupIndex, sectorIndex: labelHit.sectorIndex });
                return;
            }
            const lod = current.isExplore ? current.controller.lod() : 2;
            if (current.isExplore && lod === 0) {
                const hits = hitGalaxies(x, y);
                setHoverArea(hits.length ? { type: 'g', groupIndex: hits[0].galaxy.groupIndex } : null);
                return;
            }
            if (current.isExplore && lod === 1) {
                const hits = hitSectors(x, y, lastOptions?.focus ?? null);
                if (hits.length) {
                    setHoverArea({ type: 'b', groupIndex: hits[0].galaxy.groupIndex, sectorIndex: hits[0].sector.index });
                    return;
                }
                const gHits = hitGalaxies(x, y);
                setHoverArea(gHits.length ? { type: 'g', groupIndex: gHits[0].galaxy.groupIndex } : null);
                return;
            }
            const res = current.picker.pick(x, y, 1);
            setHoverNode(res.indices[0] ?? null, res.total);
            return;
        }
        if (drag.id !== event.pointerId) return;
        const dx = event.clientX - drag.x;
        const dy = event.clientY - drag.y;
        if (!drag.moved && Math.hypot(dx, dy) < 4) return;
        if (!drag.moved) {
            drag.moved = true;
            current.controller.pushHistory(lastOptions?.historyMeta ?? null, { wheel: false, now: nowMs() });
            onCameraInterrupt?.('drag');
        }
        drag.x = event.clientX;
        drag.y = event.clientY;
        hover = null;
        hoverTotal = 0;
        hoverArea = null;
        canvas.style.cursor = 'grabbing';
        if (drag.shift || event.shiftKey) current.pan(dx, dy);
        else current.rotate(dx, dy);
        schedule();
    });

    listen('pointerup', event => {
        if (!current || drag?.id !== event.pointerId) return;
        const moved = drag.moved;
        const [x, y] = coords(event);
        clearPointer();
        if (moved) {
            schedule();
            return;
        }
        if (lastOptions?.lens?.items?.length) {
            const fanHit = hud.pickFan(x, y);
            if (fanHit) onLensSelect?.(fanHit.item);
            else onLensClose?.();
            return;
        }
        const labelHit = hud.pickLabel(x, y);
        if (labelHit) {
            if (labelHit.type === 'node') onNodeConfirm?.(current.field, labelHit.index);
            else if (labelHit.type === 'galaxy') onGalaxyPick?.(current.field, labelHit.groupIndex);
            else if (labelHit.type === 'sector') onSectorPick?.(current.field, labelHit.groupIndex, labelHit.sectorIndex);
            return;
        }
        const lod = current.isExplore ? current.controller.lod() : 2;
        if (current.isExplore && lod === 0) {
            const hits = hitGalaxies(x, y);
            if (!hits.length) return;
            // 仅当两星系投影中心接近（<=28px）或光标落在交界模糊区（非正中点击且归一化距离差 < 0.22）时才弹消歧
            const close = hits.filter((item, k) =>
                k === 0
                || Math.hypot(item.x - hits[0].x, item.y - hits[0].y) <= 28
                || (hits[0].norm > 0.35 && item.norm - hits[0].norm < 0.22)
            );
            if (close.length >= 2) {
                onGalaxyAmbiguous?.(current.field, close.map(item => item.galaxy), { x, y });
                return;
            }
            onGalaxyPick?.(current.field, hits[0].galaxy.groupIndex);
            return;
        }
        if (current.isExplore && lod === 1) {
            const sHits = hitSectors(x, y, lastOptions?.focus ?? null);
            if (sHits.length) {
                onSectorPick?.(current.field, sHits[0].galaxy.groupIndex, sHits[0].sector.index);
                return;
            }
            const gHits = hitGalaxies(x, y);
            if (gHits.length) {
                onGalaxyPick?.(current.field, gHits[0].galaxy.groupIndex);
                return;
            }
            return;
        }
        const hit = current.picker.pickAll(x, y);
        onPick?.(current.field, { ...hit, x, y });
    });

    function cancelDrag(event) {
        if (drag?.id !== event.pointerId) return;
        clearPointer();
        schedule();
    }
    listen('pointercancel', cancelDrag);
    listen('lostpointercapture', cancelDrag);
    listen('pointerleave', () => {
        if (!drag) {
            setHoverNode(null, 0);
            onLensHover?.(null);
        }
    });

    listen('wheel', event => {
        if (!current) return;
        event.preventDefault();
        const rect = canvas.getBoundingClientRect();
        const dx = event.clientX - rect.left - rect.width / 2;
        const dy = event.clientY - rect.top - rect.height / 2;
        const deltaUnit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
        const factor = Math.exp(-clamp(event.deltaY * deltaUnit * 0.0016, -0.85, 0.85));
        current.controller.pushHistory(lastOptions?.historyMeta ?? null, { wheel: true, now: nowMs() });
        onCameraInterrupt?.('wheel');
        current.zoomAt(dx, dy, factor);
        setHoverNode(null, 0);
        schedule();
    }, false);

    function applyCommand(view, cmd, options) {
        if (!cmd) return;
        const now = options.now ?? nowMs();
        const reduced = Boolean(options.reducedMotion);
        if (cmd.recordHistory) {
            view.controller.pushHistory(cmd.historyMeta ?? options.historyMeta ?? null, { wheel: false, now });
        }
        if (cmd.restore) {
            if (cmd.animate) {
                view.controller.startFlight(cmd.restore.pose, { preset: 'back', now, reducedMotion: reduced });
            } else {
                view.controller.setPose(cmd.restore.pose);
                if (cmd.restore.lod != null) view.controller.setLod(cmd.restore.lod);
            }
            return;
        }
        if (cmd.zoomTo != null) {
            const pose = view.controller.pose();
            view.controller.startFlight({ ...pose, zoom: clamp(cmd.zoomTo, ZOOM_MIN, ZOOM_MAX) }, {
                preset: 'focus',
                duration: cmd.duration ?? 280,
                now,
                reducedMotion: reduced,
            });
            return;
        }
        if (cmd.reset) {
            view.controller.startFlight(view.controller.home(), { preset: 'reset', now, reducedMotion: reduced });
            return;
        }
        if (cmd.sector != null && cmd.group != null) {
            const target = view.targetForSector(cmd.group, cmd.sector);
            if (target) {
                view.controller.startFlight(target, { preset: 'sector', now, reducedMotion: reduced });
            }
            return;
        }
        if (cmd.index != null) {
            const target = view.targetForNode(cmd.index, view.controller.pose().zoom);
            if (target) {
                view.controller.startFlight(target, { preset: 'focus', now, reducedMotion: reduced });
            }
            return;
        }
        if (cmd.group != null) {
            const target = view.targetForGroup(cmd.group);
            if (target) {
                view.controller.startFlight(target, { preset: 'galaxy', now, reducedMotion: reduced });
            }
            return;
        }
        if (cmd.group === null) {
            view.controller.startFlight(view.controller.home(), { preset: 'reset', now, reducedMotion: reduced });
        }
    }

    function buildHudPayload(view, options) {
        const { size: sz, color, fontBody, picked, links, preview, focus, focusSector, lens } = options;
        const f = view.field;
        const isExplore = view.isExplore;
        const lod = isExplore ? view.controller.lod() : 2;
        const pose = view.controller.pose();
        const guides = [];
        const markers = [];
        const labels = [];
        const addedNodeKeys = new Set();

        const goldAccent = isExplore && !color.light ? '#ffda98' : color.mark;
        const wormholeAccent = isExplore && !color.light ? '#f2a2d0' : color.terraHi;
        const nodeLabel = i => f.labels?.[i] || String(f.ids?.[i] ?? '');
        const pushNodeLabel = (i, cfg) => {
            if (i == null || addedNodeKeys.has(i)) return;
            const pos = view.picker.position(i);
            if (!pos || pos.x < -8 || pos.x > sz.width + 8 || pos.y < -8 || pos.y > sz.height + 8) return;
            addedNodeKeys.add(i);
            labels.push({
                key: `n:${i}`,
                x: pos.x,
                y: pos.y,
                text: nodeLabel(i),
                accent: cfg.accent || groupTint(f.group?.[i], color.light, isExplore),
                emphasis: Boolean(cfg.emphasis),
                selectedStyle: Boolean(cfg.selectedStyle),
                force: Boolean(cfg.force),
                subtle: Boolean(cfg.subtle),
                alpha: cfg.alpha ?? 1,
                hit: { type: 'node', index: i },
            });
        };

        // 1. 已确认选中节点（最高优先级 + 琥珀暖金星芒双环）
        if (picked != null && view.layout.valid[picked]) {
            const pos = view.picker.position(picked);
            if (pos && pos.x >= -12 && pos.x <= sz.width + 12 && pos.y >= -12 && pos.y <= sz.height + 12) {
                markers.push({ x: pos.x, y: pos.y, stroke: goldAccent, r: 11, emphasized: true });
                pushNodeLabel(picked, { accent: goldAccent, emphasis: true, selectedStyle: true, force: true });
            }
        }

        // 2. 悬停 / 透镜预览 / 侧栏关系预览
        const lensHover = lens?.hoverIndex ?? null;
        const relPrev = preview != null && links.some(l => l.index === preview) ? preview : null;
        const activePreview = lensHover ?? relPrev ?? hover;
        if (activePreview != null && view.layout.valid[activePreview]) {
            const pos = view.picker.position(activePreview);
            if (pos && pos.x >= -12 && pos.x <= sz.width + 12 && pos.y >= -12 && pos.y <= sz.height + 12) {
                if (activePreview !== picked) {
                    markers.push({ x: pos.x, y: pos.y, stroke: isExplore && !color.light ? '#d6f4ff' : color.text, r: 8.5, emphasized: false });
                }
                pushNodeLabel(activePreview, { accent: isExplore && !color.light ? '#bfeaff' : color.text, emphasis: true });
            }
            srHover.hidden = false;
            srHover.firstChild.textContent = nodeLabel(activePreview);
        } else {
            srHover.hidden = true;
            srHover.firstChild.textContent = '';
        }

        // 3. 关系邻点标签
        if (picked != null && links.length) {
            for (const link of links.slice(0, 8)) {
                const pos = view.picker.position(link.index);
                const linkAccent = link.wormhole ? wormholeAccent : goldAccent;
                if (pos && pos.x >= 0 && pos.x <= sz.width && pos.y >= 0 && pos.y <= sz.height) {
                    markers.push({ x: pos.x, y: pos.y, stroke: linkAccent, r: 5, emphasized: false });
                }
                pushNodeLabel(link.index, { accent: linkAccent, alpha: 0.92 });
            }
        }

        // 4. 探索模式星系与航区柔光星芒导引环 + 名牌
        if (isExplore) {
            const galaxyAlpha = clamp((2.35 - pose.zoom) / 0.95, 0, 1);
            const sectorAlpha = clamp((pose.zoom - 1.45) / 0.72, 0, 1) * clamp((6.3 - pose.zoom) / 1.75, 0, 1);
            const galaxies = view.layout.galaxies;
            const galaxiesOrdered = focus != null && view.layout.galaxyByGroup.has(focus)
                ? [view.layout.galaxyByGroup.get(focus), ...galaxies.filter(g => g.groupIndex !== focus)]
                : galaxies;

            if (lod === 0 || galaxyAlpha > 0.05) {
                for (const g of galaxiesOrdered) {
                    const p = view.projectWorld(g.center, sz.width, sz.height);
                    if (p.x < -20 || p.x > sz.width + 20 || p.y < -20 || p.y > sz.height + 20) continue;
                    const tint = groupTint(g.groupIndex, color.light, true);
                    const amp = focus == null || focus === g.groupIndex ? 1 : 0.42;
                    const hovered = hoverArea?.type === 'g' && hoverArea.groupIndex === g.groupIndex;
                    // 全景下只给星系柔和微光引导（不再画生硬实圈），悬停或聚焦时突显开口可进入环
                    guides.push({
                        x: p.x,
                        y: p.y,
                        r: hovered || g.groupIndex === focus ? 12 : 8.5,
                        tint,
                        glow: true,
                        ringAlpha: (hovered || g.groupIndex === focus ? 0.85 : 0.36) * Math.max(galaxyAlpha, hovered ? 0.95 : 0) * amp,
                        alpha: Math.max(galaxyAlpha, hovered ? 0.95 : 0) * amp,
                    });
                    if (lod === 0 || hovered) {
                        labels.push({
                            key: `g:${g.groupIndex}`,
                            x: p.x,
                            y: p.y,
                            text: g.label,
                            accent: tint,
                            emphasis: g.groupIndex === focus || hovered,
                            alpha: Math.max(0.84, galaxyAlpha) * amp,
                            hit: { type: 'galaxy', groupIndex: g.groupIndex },
                        });
                    }
                }
            }

            if (lod === 1 || sectorAlpha > 0.05) {
                const targetGalaxies = focus != null && view.layout.galaxyByGroup.has(focus)
                    ? [view.layout.galaxyByGroup.get(focus)]
                    : galaxiesOrdered.slice(0, 4);
                for (const g of targetGalaxies) {
                    const tint = groupTint(g.groupIndex, color.light, true);
                    for (const s of g.sectors) {
                        const p = view.projectWorld(s.center, sz.width, sz.height);
                        if (p.x < -16 || p.x > sz.width + 16 || p.y < -16 || p.y > sz.height + 16) continue;
                        const hovered = hoverArea?.type === 'b' && hoverArea.groupIndex === g.groupIndex && hoverArea.sectorIndex === s.index;
                        const active = focus === g.groupIndex && focusSector === s.index;
                        const a = Math.max(sectorAlpha, lod === 1 ? 0.9 : 0);
                        guides.push({
                            x: p.x,
                            y: p.y,
                            r: hovered || active ? 13 : 10,
                            tint,
                            glow: true,
                            ringAlpha: a * (hovered || active ? 0.95 : 0.72),
                            alpha: a,
                        });
                        if (lod === 1 || hovered) {
                            labels.push({
                                key: `b:${g.groupIndex}:${s.index}`,
                                x: p.x,
                                y: p.y,
                                text: focus == null ? `${g.label} · ${s.label}` : s.label,
                                accent: tint,
                                emphasis: active || hovered,
                                alpha: Math.max(0.82, sectorAlpha),
                                hit: { type: 'sector', groupIndex: g.groupIndex, sectorIndex: s.index },
                            });
                        }
                    }
                }
            }

            // 5. 单星层高权重代表星
            if (lod === 2 && !links.length) {
                const repPool = [];
                if (focus != null && view.layout.galaxyByGroup.has(focus)) {
                    const g = view.layout.galaxyByGroup.get(focus);
                    if (focusSector != null && g.sectors[focusSector]) {
                        repPool.push(...g.sectors[focusSector].representatives);
                    } else {
                        repPool.push(...g.representatives);
                    }
                } else {
                    for (const g of galaxiesOrdered.slice(0, 6)) {
                        repPool.push(...g.representatives.slice(0, 3));
                    }
                }
                for (const idx of repPool) {
                    pushNodeLabel(idx, { subtle: true, alpha: 0.88 });
                }
            }
        }

        let hoverBadge = null;
        if (!lens && hover != null && hoverTotal > 1) {
            const hp = view.picker.position(hover);
            if (hp) hoverBadge = { x: hp.x, y: hp.y, total: hoverTotal };
        }

        let lensPayload = null;
        if (lens && lens.items?.length) {
            const firstPos = lens.items[0] != null ? view.picker.position(lens.items[0].index) : null;
            lensPayload = {
                ...lens,
                anchor: lens.anchor || firstPos,
                items: lens.items.map(item => ({
                    ...item,
                    tint: groupTint(f.group?.[item.index], color.light, isExplore),
                })),
            };
        }

        return {
            size: sz,
            color,
            fontBody,
            isExplore,
            guides,
            markers,
            labels,
            lens: lensPayload,
            hoverBadge,
        };
    }

    return {
        draw(field, options) {
            const submode = options.submode === 'explore' ? 'explore' : 'science';
            const nextView = getView(field, submode);
            if (current !== nextView) {
                clearPointer();
                current?.controller.cancelFlight();
                current = nextView;
                hud.clearMemory();
            }
            canvas.hidden = false;
            if (!size || size.width !== options.size.width || size.height !== options.size.height || size.ratio !== options.size.ratio) {
                size = options.size;
                renderer.setDrawingBufferSize(size.width, size.height, size.ratio);
            }
            if (options.command) {
                clearPointer();
                applyCommand(current, options.command, options);
            }
            const now = options.now ?? nowMs();
            let flying = false;
            if (options.settleFlight) {
                current.controller.finishFlight();
                flying = false;
            } else {
                flying = current.controller.step(now);
            }
            lastOptions = options;
            current.draw(renderer, { ...options, lensActive: Boolean(options.lens?.items?.length) });
            renderCount++;
            hud.render(buildHudPayload(current, options));
            return {
                count: current.count,
                flying,
                lod: current.isExplore ? current.controller.lod() : 2,
                zoom: current.controller.pose().zoom,
                history: current.controller.historyLength(),
            };
        },
        getExploreData(field) {
            return getView(field, 'explore').layout;
        },
        prewarm(field, submode, color) {
            if (!field?.count || gl.isContextLost()) return;
            const view = getView(field, submode === 'explore' ? 'explore' : 'science');
            view.prewarm(renderer, color);
        },
        getCameraSnapshot(field, submode) {
            const view = views.get(field)?.[submode];
            return view ? view.controller.snapshot() : null;
        },
        popHistory(field, submode, { reducedMotion = false, now } = {}) {
            const view = views.get(field)?.[submode];
            if (!view) return null;
            const prev = view.controller.popHistory();
            if (!prev) return null;
            view.controller.startFlight(prev.pose, {
                preset: 'back',
                now: now ?? nowMs(),
                reducedMotion,
            });
            return prev;
        },
        setZoomImmediate(zoom, meta = null) {
            if (!current) return;
            current.controller.pushHistory(meta ?? lastOptions?.historyMeta ?? null, { wheel: true, now: nowMs() });
            current.controller.cancelFlight();
            const pose = current.controller.pose();
            current.controller.setPose({ ...pose, zoom: clamp(zoom, ZOOM_MIN, ZOOM_MAX) });
        },
        nudgeRotate(dYaw, dPitch, meta = null, recordHistory = true) {
            if (!current) return;
            if (recordHistory) {
                current.controller.pushHistory(meta ?? lastOptions?.historyMeta ?? null, { wheel: true, now: nowMs() });
            }
            current.controller.cancelFlight();
            const pose = current.controller.pose();
            current.controller.setPose({
                ...pose,
                yaw: pose.yaw + dYaw,
                pitch: clamp(pose.pitch + dPitch, -Math.PI / 2, Math.PI / 2),
            });
        },
        clearTextCache() {
            hud.clearTextCache();
        },
        cancelFlight() {
            return current?.controller.cancelFlight() ?? false;
        },
        pause() {
            current?.controller.pause(nowMs());
        },
        resume() {
            current?.controller.resume(nowMs());
        },
        hide,
        positionOf: index => current?.picker.position(index) ?? null,
        inspect: () => current ? {
            ...current.inspect(),
            hover,
            hoverTotal,
            renderCount,
            ...hud.inspect(),
        } : null,
        dispose() {
            events.abort();
            hide();
            for (const pair of views.values()) {
                pair.science?.dispose();
                pair.explore?.dispose();
            }
            views.clear();
            hud.dispose();
            renderer.dispose();
            if (!gl.isContextLost()) renderer.forceContextLoss();
            canvas.remove();
            srHover.remove();
        },
    };
}
