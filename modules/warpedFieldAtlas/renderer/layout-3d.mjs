// 全景排布用 [0, 2π] 弧度；查询返回的 theta（度）与此无关。
// 保留接缝的两个端点（南北极），包括 Float32 舍入误差；超出一圈的角按周期折回。
const TAU = 2 * Math.PI;
function radians(a) {
    if (a >= -1e-6 && a <= TAU + 1e-6) return Math.max(0, Math.min(TAU, a));
    return (a % TAU + TAU) % TAU;
}

// 保持与快照相同的下标。缺坐标的行不进入绘制索引，也不冒充原点。
export function buildLayout(field) {
    const { count, angle, radius } = field;
    const xyz = new Float32Array(3 * count);
    const valid = new Uint8Array(count);
    const indices = new Uint32Array(count);
    let n = 0, outer = 0;
    for (let i = 0; i < count; i++) {
        const r = radius[i];
        if (!Number.isFinite(angle[i]) || !Number.isFinite(r) || r < 0 || field.ids[i] == null) continue;
        const a = radians(angle[i]);
        const h = a / Math.PI - 1;
        const theta = 12 * a;
        const ring = r * Math.sqrt(Math.max(0, 1 - h * h));
        xyz[3 * i] = ring * Math.sin(theta);
        xyz[3 * i + 1] = r * h;
        xyz[3 * i + 2] = -ring * Math.cos(theta);
        valid[i] = 1;
        indices[n++] = i;
        outer = Math.max(outer, r);
    }
    return { xyz, valid, indices: indices.subarray(0, n), outer };
}

// 正交投影。镜头变化后第一次拾取才建立屏幕网格；旋转过程中无需逐点投影。
// 使用 CSS 像素而非绘图缓冲区像素。悬停和点击共用距离、深度、下标的排序。
export function createPicker({ xyz, valid, indices }, reach) {
    const next = new Int32Array(valid.length);
    const screen = new Float32Array(xyz.length);
    const clip = new Float64Array(16);
    let width, height, columns, rows, cells, visible, sample;
    function update(matrix, w, h) {
        if (width === w && height === h && clip.every((v, k) => v === matrix[k])) return;
        width = w;
        height = h;
        clip.set(matrix);
        visible = null;
    }
    function project(i) {
        const j = 3 * i;
        const x = xyz[j], y = xyz[j + 1], z = xyz[j + 2];
        screen[j] = (1 + clip[0] * x + clip[4] * y + clip[8] * z + clip[12]) * width / 2;
        screen[j + 1] = (1 - clip[1] * x - clip[5] * y - clip[9] * z - clip[13]) * height / 2;
        screen[j + 2] = clip[2] * x + clip[6] * y + clip[10] * z + clip[14];
    }
    function position(i) {
        if (!valid[i]) return null;
        if (visible == null) project(i);
        return { x: screen[3 * i], y: screen[3 * i + 1] };
    }
    function depthOf(i) {
        if (!valid[i]) return null;
        if (visible == null) project(i);
        return screen[3 * i + 2];
    }
    function indexScreen() {
        if (visible != null) return;
        columns = Math.max(1, Math.ceil(width / reach));
        rows = Math.max(1, Math.ceil(height / reach));
        if (cells?.length !== columns * rows) cells = new Int32Array(columns * rows);
        cells.fill(-1);
        visible = 0;
        sample = null;
        for (const i of indices) {
            project(i);
            const x = screen[3 * i], y = screen[3 * i + 1];
            if (x < 0 || x > width || y < 0 || y > height || Math.abs(screen[3 * i + 2]) > 1) continue;
            const col = Math.min(columns - 1, Math.floor(x / reach));
            const row = Math.min(rows - 1, Math.floor(y / reach));
            const cell = row * columns + col;
            next[i] = cells[cell];
            cells[cell] = i;
            visible++;
            if (sample == null) sample = i;
        }
    }
    function collect(x, y, limit = 12, radius = reach) {
        indexScreen();
        if (!width || !height || !visible) return { total: 0, indices: [], tight: 0 };
        const span = Math.max(1, Math.ceil(radius / reach));
        const cx = Math.floor(x / reach), cy = Math.floor(y / reach);
        const r2 = radius * radius;
        const r0 = Math.max(0, cy - span), r1 = Math.min(rows - 1, cy + span);
        const c0 = Math.max(0, cx - span), c1 = Math.min(columns - 1, cx + span);
        if (limit === 1) {
            let bestI = -1, bestD = Infinity, bestZ = Infinity, total = 0;
            for (let row = r0; row <= r1; row++) {
                for (let col = c0; col <= c1; col++) {
                    for (let i = cells[row * columns + col]; i !== -1; i = next[i]) {
                        const d = (screen[3 * i] - x) ** 2 + (screen[3 * i + 1] - y) ** 2;
                        if (d > r2) continue;
                        total++;
                        const z = screen[3 * i + 2];
                        if (d < bestD || (d === bestD && (z < bestZ || (z === bestZ && i < bestI)))) {
                            bestI = i;
                            bestD = d;
                            bestZ = z;
                        }
                    }
                }
            }
            return { total, indices: bestI === -1 ? [] : [bestI], tight: total ? 1 : 0 };
        }
        const hits = [];
        for (let row = r0; row <= r1; row++) {
            for (let col = c0; col <= c1; col++) {
                for (let i = cells[row * columns + col]; i !== -1; i = next[i]) {
                    const d = (screen[3 * i] - x) ** 2 + (screen[3 * i + 1] - y) ** 2;
                    if (d > r2) continue;
                    hits.push({ i, d, z: screen[3 * i + 2] });
                }
            }
        }
        hits.sort((a, b) => a.d - b.d || a.z - b.z || a.i - b.i);
        const total = hits.length;
        const tightR = total > 0 ? Math.max(4, Math.min(radius, radius * Math.sqrt(5 / total))) : 0;
        const tightR2 = tightR * tightR;
        let tight = 0;
        for (let k = 0; k < total; k++) {
            if (hits[k].d <= tightR2) tight++;
            else break;
        }
        const slice = Number.isFinite(limit) && limit < total ? hits.slice(0, limit) : hits;
        return { total, indices: slice.map(hit => hit.i), tight };
    }
    function pick(x, y, limit = 12) {
        const res = collect(x, y, limit, reach);
        return { total: res.total, indices: res.indices };
    }
    function pickAll(x, y, radius = reach) {
        return collect(x, y, Infinity, radius);
    }
    function inspect() {
        indexScreen();
        return { nodesOnScreen: visible, sample: sample == null ? null : { index: sample, ...position(sample) } };
    }
    return { update, position, depthOf, pick, pickAll, inspect };
}
