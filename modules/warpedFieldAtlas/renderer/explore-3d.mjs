// Mnemosyne 星空探索视图独立坐标与空间层级（星系 -> 航区 -> 单星）。
// 纯函数、完全确定性、绝不改写快照原始数组（angle / radius / group / ids / groups），
// 也不读二维展开态（shown / wx / wy）。
// 高性能实现：零临时对象映射、数字 ID 零字符串分配、Top-K 线性扫描、已排序角序快速跳过。

const TAU = Math.PI * 2;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const FLAG_ENTRY = 1;
const FLAG_DIRECTION = 2;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function normAngle(a) {
    if (a >= 0 && a < TAU) return a;
    const m = a % TAU;
    return m < 0 ? m + TAU : m;
}

// 确定性 FNV-1a 32-bit 哈希（仅字符串键使用）
function fnv1a(str, seed = 2166136261) {
    let h = seed >>> 0;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
    }
    return h >>> 0;
}

// 整数 ID 极速确定性哈希（避免 30k+ 次 String(id) 分配）
function hashId(id, seed) {
    if (typeof id === 'number') {
        let x = ((id | 0) ^ seed) >>> 0;
        x = Math.imul(x ^ (x >>> 16), 2246822519) >>> 0;
        x = Math.imul(x ^ (x >>> 13), 3266489917) >>> 0;
        return (x ^ (x >>> 16)) >>> 0;
    }
    return fnv1a(String(id), seed);
}

// 从 32 位哈希派生 [0, 1) 确定性伪随机数
function hashUnit(seed, salt = 0) {
    let x = (seed ^ Math.imul(salt + 1, 2654435761)) >>> 0;
    x ^= x >>> 16;
    x = Math.imul(x, 2246822519) >>> 0;
    x ^= x >>> 13;
    x = Math.imul(x, 3266489917) >>> 0;
    x ^= x >>> 16;
    return (x >>> 0) / 4294967296;
}

// 局部正交基：限制俯仰偏角，避免全景视角下星系压扁成竖条
function localBasis(fingerprint) {
    const roll = hashUnit(fingerprint, 11) * TAU;
    const tiltX = (hashUnit(fingerprint, 17) - 0.5) * 0.85;
    const tiltY = (hashUnit(fingerprint, 19) - 0.5) * 0.85;
    const cr = Math.cos(roll), sr = Math.sin(roll);
    const cx = Math.cos(tiltX), sx = Math.sin(tiltX);
    const cy = Math.cos(tiltY), sy = Math.sin(tiltY);
    const rot = (x, y, z) => {
        const y1 = y * cx - z * sx;
        const z1 = y * sx + z * cx;
        return [x * cy + z1 * sy, y1, -x * sy + z1 * cy];
    };
    const u = rot(cr, sr, 0);
    const v = rot(-sr, cr, 0);
    const w = rot(0, 0, 1);
    return { u, v, w, tilt: tiltX, roll };
}

function compareStableId(aId, bId, aIdx, bIdx) {
    if (typeof aId === 'number' && typeof bId === 'number') {
        return aId !== bId ? aId - bId : aIdx - bIdx;
    }
    const sa = String(aId);
    const sb = String(bId);
    if (sa < sb) return -1;
    if (sa > sb) return 1;
    return aIdx - bIdx;
}

// 线性 O(N) 取 Top-K 代表星（取代全量 O(N log N) sort）
function topKBySalience(members, salience, k) {
    const out = [];
    const len = members.length;
    for (let m = 0; m < len; m++) {
        const idx = members[m];
        const s = salience[idx];
        let pos = out.length;
        if (pos === k) {
            const last = out[k - 1];
            if (s < salience[last] || (s === salience[last] && idx > last)) continue;
            pos = k - 1;
        }
        while (pos > 0) {
            const prev = out[pos - 1];
            const ps = salience[prev];
            if (s < ps || (s === ps && idx > prev)) break;
            if (pos < k) out[pos] = prev;
            pos--;
        }
        out[pos] = idx;
    }
    return out;
}

function nodeSalience(flags, quantile, i, idHash) {
    const f = flags ? (flags[i] || 0) : 0;
    const qVal = quantile ? quantile[i] : NaN;
    const q = Number.isFinite(qVal) ? clamp(qVal, 0, 1) : 0.35;
    const spark = Math.pow(hashUnit(idHash, 31), 3.1);
    let score = q * 0.42 + spark * 0.45;
    if (f & FLAG_ENTRY) score = Math.max(score, 0.78) + 0.18;
    else if (f & FLAG_DIRECTION) score = Math.max(score, 0.64) + 0.12;
    return clamp(score, 0.04, 1);
}

export function buildExploreLayout(field) {
    const count = field?.count || 0;
    const xyz = new Float32Array(3 * count);
    const valid = new Uint8Array(count);
    const indices = new Uint32Array(count);
    const nodeGalaxy = new Int32Array(count).fill(-1);
    const nodeSector = new Int32Array(count).fill(-1);
    const salience = new Float32Array(count);
    if (!count) {
        return {
            xyz, valid, indices: indices.subarray(0, 0), outer: 1,
            galaxies: [], galaxyByGroup: new Map(), nodeGalaxy, nodeSector, salience,
        };
    }

    const { angle, radius, ids, flags, quantile } = field;
    const rawGroup = field.group || [];
    const rawGroups = Array.isArray(field.groups) ? field.groups : [];
    const groupLimit = rawGroups.length;

    // 预存归一化角度（O(N) 一次算完，避免排序时反复取模与对象分配）
    const normAng = new Float32Array(count);
    const buckets = new Map();
    let validCount = 0;

    for (let i = 0; i < count; i++) {
        const a = angle?.[i];
        const r = radius?.[i];
        if (!Number.isFinite(a) || !Number.isFinite(r) || r < 0 || ids?.[i] == null) continue;
        valid[i] = 1;
        indices[validCount++] = i;
        normAng[i] = normAngle(a);
        const gRaw = rawGroup[i];
        const gKey = Number.isInteger(gRaw) && gRaw >= 0 && gRaw < groupLimit ? gRaw : -1;
        let list = buckets.get(gKey);
        if (!list) {
            list = [];
            buckets.set(gKey, list);
        }
        list.push(i);
    }

    const validIndices = indices.subarray(0, validCount);
    if (!validCount) {
        return {
            xyz, valid, indices: validIndices, outer: 1,
            galaxies: [], galaxyByGroup: new Map(), nodeGalaxy, nodeSector, salience,
        };
    }

    // 整理非空星系（使用顺序无关的可交换成员 ID 指纹，免去 30k 全量字符串排序！）
    const rawEntries = [];
    for (const [gKey, members] of buckets.entries()) {
        if (!members.length) continue;
        const meta = gKey >= 0 ? rawGroups[gKey] : null;
        const label = gKey >= 0 ? (meta?.label || `话题团 ${gKey + 1}`) : '未分组';
        let xorAcc = 0;
        let sumAcc = 0;
        for (let k = 0; k < members.length; k++) {
            const h = hashId(ids[members[k]], 2166136261);
            xorAcc = (xorAcc ^ h) >>> 0;
            sumAcc = (sumAcc + Math.imul(h, 2654435761)) >>> 0;
        }
        const fp = (fnv1a(`${gKey}:${label}:${members.length}`) ^ xorAcc ^ Math.imul(sumAcc, 2246822519)) >>> 0;
        rawEntries.push({ groupIndex: gKey, label, members, fingerprint: fp });
    }
    rawEntries.sort((a, b) => b.members.length - a.members.length
        || (a.groupIndex === -1 ? 1 : b.groupIndex === -1 ? -1 : a.groupIndex - b.groupIndex));

    const G = rawEntries.length;
    const countsSorted = rawEntries.map(e => e.members.length).sort((a, b) => a - b);
    const refN = Math.max(1, countsSorted[Math.floor(countsSorted.length / 2)] || 1);

    const centers = rawEntries.map((entry, idx) => {
        const envelope = clamp(0.145 * Math.sqrt(entry.members.length / refN), 0.085, 0.245);
        if (G === 1) return { x: 0, y: 0, z: 0, r: envelope };
        if (idx === 0) {
            return {
                x: (hashUnit(entry.fingerprint, 2) - 0.58) * 0.22,
                y: (hashUnit(entry.fingerprint, 5) - 0.5) * 0.16,
                z: (hashUnit(entry.fingerprint, 9) - 0.5) * 0.18,
                r: envelope,
            };
        }
        const ringT = Math.sqrt((idx + 0.35) / G);
        const theta = idx * GOLDEN_ANGLE + (hashUnit(entry.fingerprint, 3) - 0.5) * 0.28;
        const zWave = (hashUnit(entry.fingerprint, 7) - 0.5) * 0.85;
        return {
            x: Math.cos(theta) * ringT * 1.18,
            y: Math.sin(theta) * ringT * 0.78,
            z: zWave * (0.35 + 0.35 * ringT),
            r: envelope,
        };
    });

    if (G > 1) {
        for (let iter = 0; iter < 28; iter++) {
            for (let a = 0; a < G; a++) {
                const ca = centers[a];
                for (let b = a + 1; b < G; b++) {
                    const cb = centers[b];
                    let dx = cb.x - ca.x;
                    let dy = cb.y - ca.y;
                    let dz = cb.z - ca.z;
                    let dist = Math.hypot(dx, dy, dz);
                    const minDist = (ca.r + cb.r) * 1.24 + 0.035;
                    if (dist < minDist) {
                        if (dist < 1e-6) {
                            const phi = a * 1.7 + b * 2.3;
                            dx = Math.cos(phi);
                            dy = Math.sin(phi) * 0.6;
                            dz = Math.sin(phi * 1.3) * 0.4;
                            dist = Math.hypot(dx, dy, dz);
                        }
                        const push = (minDist - dist) * 0.5 / dist;
                        ca.x -= dx * push; ca.y -= dy * push; ca.z -= dz * push * 0.7;
                        cb.x += dx * push; cb.y += dy * push; cb.z += dz * push * 0.7;
                    }
                }
            }
            for (let a = 0; a < G; a++) {
                const c = centers[a];
                const ellip = Math.hypot(c.x / 1.28, c.y / 0.86, c.z / 0.62);
                if (ellip > 1.05) {
                    const pull = 1 - 0.1 * (ellip - 1.05) / ellip;
                    c.x *= pull; c.y *= pull; c.z *= pull;
                }
            }
        }
        let mx = 0, my = 0, mz = 0;
        for (const c of centers) { mx += c.x; my += c.y; mz += c.z; }
        mx /= G; my /= G; mz /= G;
        let maxR = 0.01;
        for (const c of centers) {
            c.x -= mx; c.y -= my; c.z -= mz;
            maxR = Math.max(maxR, Math.hypot(c.x / 1.16, c.y / 0.92, c.z / 0.92) + c.r * 0.85);
        }
        const norm = 0.96 / maxR;
        for (const c of centers) {
            c.x *= norm; c.y *= norm; c.z *= norm;
            c.r = clamp(c.r * norm * 1.06, 0.075, 0.245);
        }
    }

    const galaxies = [];
    const galaxyByGroup = new Map();
    let outer = 0;

    for (let gOrder = 0; gOrder < G; gOrder++) {
        const entry = rawEntries[gOrder];
        const center = centers[gOrder];
        const members = entry.members;
        const n = members.length;
        const basis = localBasis(entry.fingerprint);
        const bu0 = basis.u[0], bu1 = basis.u[1], bu2 = basis.u[2];
        const bv0 = basis.v[0], bv1 = basis.v[1], bv2 = basis.v[2];
        const bw0 = basis.w[0], bw1 = basis.w[1], bw2 = basis.w[2];

        // 检查是否已按原始角序递增（真实快照同组通常已近似有序），否则直接原地排序下标，零对象分配
        let sortedAlready = true;
        for (let k = 1; k < n; k++) {
            const prev = members[k - 1], cur = members[k];
            const da = normAng[cur] - normAng[prev];
            if (da < 0 || (da === 0 && compareStableId(ids[prev], ids[cur], prev, cur) > 0)) {
                sortedAlready = false;
                break;
            }
        }
        if (!sortedAlready) {
            members.sort((a, b) => {
                const da = normAng[a] - normAng[b];
                return da !== 0 ? da : compareStableId(ids[a], ids[b], a, b);
            });
        }

        // 寻找 0/2π 接缝最大角间隙作为展开起点
        let startOffset = 0;
        let rMin = Infinity, rMax = -Infinity;
        if (n > 1) {
            let maxGap = -1;
            for (let k = 0; k < n; k++) {
                const idx = members[k];
                const rv = radius[idx];
                if (rv < rMin) rMin = rv;
                if (rv > rMax) rMax = rv;
                const curA = normAng[idx];
                const nextA = k + 1 < n ? normAng[members[k + 1]] : normAng[members[0]] + TAU;
                const gap = nextA - curA;
                if (gap > maxGap) {
                    maxGap = gap;
                    startOffset = (k + 1) % n;
                }
            }
        } else {
            rMin = rMax = radius[members[0]];
        }
        const rSpan = Math.max(1e-6, rMax - rMin);

        const sectorCount = clamp(Math.ceil(n / 240), 1, 12);
        const sectors = [];
        const basePhi = hashUnit(entry.fingerprint, 23) * TAU;
        const galaxyRadius = center.r;
        const armCount = (entry.fingerprint % 2 === 0) ? 2 : 3;
        const ovalAspect = 0.74 + 0.12 * hashUnit(entry.fingerprint, 29);

        let galaxyMaxDist = galaxyRadius;
        const cx = center.x, cy = center.y, cz = center.z;

        for (let b = 0; b < sectorCount; b++) {
            const from = Math.floor((b * n) / sectorCount);
            const to = Math.floor(((b + 1) * n) / sectorCount);
            const countB = to - from;

            let sx = cx, sy = cy, sz = cz;
            let sectorRadius = galaxyRadius * 0.72;
            if (sectorCount > 1 && b > 0) {
                const outerCount = sectorCount - 1;
                const idxB = b - 1;
                const twoTier = outerCount > 6;
                const halfOuter = Math.ceil(outerCount / 2);
                const tier = twoTier && idxB >= halfOuter ? 1 : 0;
                const tierCount = twoTier ? (tier === 0 ? halfOuter : outerCount - halfOuter) : outerCount;
                const tierPos = twoTier && tier === 1 ? idxB - halfOuter : idxB;
                const ringAngle = basePhi + (tierPos / tierCount) * TAU + (tier ? Math.PI / tierCount : 0)
                    + (hashUnit(entry.fingerprint, 50 + b) - 0.5) * 0.24;
                const ringDist = galaxyRadius * (twoTier
                    ? (tier === 0 ? 0.44 : 0.72)
                    : (outerCount <= 3 ? 0.48 : 0.56)) * (0.9 + 0.16 * hashUnit(entry.fingerprint, 70 + b));
                const lu = Math.cos(ringAngle) * ringDist;
                const lv = Math.sin(ringAngle) * ringDist * 0.78;
                const lw = Math.sin(ringAngle * 2) * galaxyRadius * 0.14;
                sx = cx + bu0 * lu + bv0 * lv + bw0 * lw;
                sy = cy + bu1 * lu + bv1 * lv + bw1 * lw;
                sz = cz + bu2 * lu + bv2 * lv + bw2 * lw;
                sectorRadius = clamp(galaxyRadius * (0.86 / Math.pow(sectorCount, 0.36)), 0.045, galaxyRadius * 0.58);
            } else if (sectorCount > 1 && b === 0) {
                sectorRadius = clamp(galaxyRadius * 0.52, 0.048, galaxyRadius * 0.56);
            }

            const sectorMembers = new Uint32Array(countB);
            const sectorSeed = (entry.fingerprint ^ Math.imul(b + 1, 997)) >>> 0;
            let maxLocalDist2 = 0;

            for (let k = 0; k < countB; k++) {
                const pos = from + k + startOffset;
                const idx = members[pos >= n ? pos - n : pos];
                sectorMembers[k] = idx;
                nodeGalaxy[idx] = gOrder;
                nodeSector[idx] = b;

                const idHash = hashId(ids[idx], sectorSeed);
                salience[idx] = nodeSalience(flags, quantile, idx, idHash);

                const u1 = hashUnit(idHash, 1);
                const u2 = hashUnit(idHash, 2);
                const u3 = hashUnit(idHash, 3);
                const u4 = hashUnit(idHash, 4);
                const rNorm = (radius[idx] - rMin) / rSpan;

                const radialPull = countB === 1
                    ? 0
                    : clamp(Math.pow(u1, 1.38) * 0.76 + rNorm * 0.24, 0, 1.08);
                const arm = (k % armCount) * (TAU / armCount);
                const scatter = (u2 + u3 - 1) * (0.55 + 1.15 * radialPull);
                const theta = basePhi + b * 0.78 + arm + radialPull * 3.1 + scatter;
                const dist = sectorRadius * radialPull;

                const lu = Math.cos(theta) * dist;
                const lv = Math.sin(theta) * dist * ovalAspect;
                const thickness = sectorRadius * (0.34 - 0.14 * radialPull);
                const lw = (u4 - 0.5) * 2 * thickness * Math.pow(hashUnit(idHash, 5), 0.7);

                const px = sx + bu0 * lu + bv0 * lv + bw0 * lw;
                const py = sy + bu1 * lu + bv1 * lv + bw1 * lw;
                const pz = sz + bu2 * lu + bv2 * lv + bw2 * lw;

                const j = 3 * idx;
                xyz[j] = px;
                xyz[j + 1] = py;
                xyz[j + 2] = pz;

                const dlx = px - sx, dly = py - sy, dlz = pz - sz;
                const dLocal2 = dlx * dlx + dly * dly + dlz * dlz;
                if (dLocal2 > maxLocalDist2) maxLocalDist2 = dLocal2;

                const dgx = px - cx, dgy = py - cy, dgz = pz - cz;
                const dGal = Math.hypot(dgx, dgy, dgz);
                if (dGal > galaxyMaxDist) galaxyMaxDist = dGal;

                const dWorld = Math.hypot(px, py, pz);
                if (dWorld > outer) outer = dWorld;
            }

            const reps = topKBySalience(sectorMembers, salience, 8);
            const code = String(b + 1).padStart(2, '0');
            sectors.push({
                galaxyOrder: gOrder,
                groupIndex: entry.groupIndex,
                index: b,
                code,
                label: `${code} 区`,
                title: `${code} 区 · ${countB}`,
                count: countB,
                center: [sx, sy, sz],
                radius: Math.max(0.025, Math.sqrt(maxLocalDist2) || sectorRadius),
                members: sectorMembers,
                representatives: reps,
            });
        }

        const reps = topKBySalience(members, salience, 12);
        const galaxy = {
            order: gOrder,
            groupIndex: entry.groupIndex,
            label: entry.label,
            count: n,
            fingerprint: entry.fingerprint,
            tilt: basis.roll,
            center: [cx, cy, cz],
            radius: galaxyMaxDist,
            envelope: galaxyRadius,
            singleSector: sectors.length <= 1,
            sectors,
            representatives: reps,
        };
        galaxies.push(galaxy);
        galaxyByGroup.set(entry.groupIndex, galaxy);
    }

    return {
        xyz,
        valid,
        indices: validIndices,
        outer: Math.max(outer, 1),
        galaxies,
        galaxyByGroup,
        nodeGalaxy,
        nodeSector,
        salience,
    };
}
