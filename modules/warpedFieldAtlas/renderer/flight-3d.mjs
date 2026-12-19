// 可打断的对数曲线相机飞行、历史栈（合并 300ms 连续滚轮）与三级 LOD 迟滞状态机。
// 纯数学/状态机模块，无 DOM/WebGL 依赖，便于单元测试与 3D 场景共用。

export const ZOOM_MIN = 0.6;
export const ZOOM_MAX = 80;
export const HISTORY_LIMIT = 40;
export const WHEEL_MERGE_MS = 300;
const TAU = Math.PI * 2;

export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// 将任意弧度归一化到 (-π, π]，确保旋转多圈后飞行复位走最短弧而不原地疯转。
export function normalizeYaw(rad) {
    const wrapped = ((rad + Math.PI) % TAU + TAU) % TAU - Math.PI;
    return wrapped === -Math.PI ? Math.PI : wrapped;
}

export function shortestYawDelta(fromYaw, toYaw) {
    return normalizeYaw(toYaw - fromYaw);
}

// 五次步阶：起止位置、速度与加速度均连续为零。
export function quintic(u) {
    const t = clamp(u, 0, 1);
    return t * t * t * (10 + t * (-15 + 6 * t));
}

// 远距平移时按模型空间归一化位移施加拉远弧度 B ∈ [0, 1.55]。
export function logZoomBridge(distNorm, z0, z1) {
    const d = Math.max(0, Number.isFinite(distNorm) ? distNorm : 0);
    const minZ = Math.max(ZOOM_MIN, Math.min(z0, z1));
    return clamp(0.46 * Math.log2(1 + d * minZ), 0, 1.55);
}

// 归一化位移与倍率差自适应飞行时长。
export function flightDuration(preset, { distNorm = 0, z0 = 1, z1 = 1, reducedMotion = false } = {}) {
    if (reducedMotion) return 0;
    if (preset === 'galaxy') return 760;
    if (preset === 'sector') return 640;
    if (preset === 'back') return 560;
    if (preset === 'reset') return 660;
    const d = Math.max(0, Number.isFinite(distNorm) ? distNorm : 0);
    const ratio = Math.max(1e-6, z1) / Math.max(1e-6, z0);
    const ms = 390 + 145 * Math.log2(1 + d * Math.max(1, z0)) + 120 * Math.abs(Math.log2(ratio));
    return Math.round(clamp(ms, 420, 1080));
}

// 三级 LOD 双阈值迟滞交接，防止触控板在临界处反复跳层；大幅缩放可直接跨级。
// 0 = 全景（星系层），1 = 航区层，2 = 单星层。
export function stepLod(zoom, prev = 0) {
    let lod = prev;
    if (zoom >= 5.6) lod = 2;
    else if (lod === 2 && zoom < 4.6) lod = 1;
    if (zoom < 1.6) lod = 0;
    else if (lod === 0 && zoom >= 1.9) lod = 1;
    return lod;
}

export function clonePose(pose) {
    return {
        center: [pose.center[0], pose.center[1], pose.center[2]],
        zoom: clamp(pose.zoom, ZOOM_MIN, ZOOM_MAX),
        yaw: pose.yaw,
        pitch: clamp(pose.pitch, -Math.PI / 2, Math.PI / 2),
    };
}

export function sampleFlight(flight, now) {
    const duration = flight.duration;
    const u = duration <= 0 ? 1 : clamp((now - flight.t0) / duration, 0, 1);
    if (u >= 1) {
        return { pose: clonePose(flight.to), done: true, u: 1 };
    }
    const s = quintic(u);
    const a = flight.from;
    const b = flight.to;
    const l0 = Math.log2(a.zoom);
    const l1 = Math.log2(b.zoom);
    const logZ = (1 - s) * l0 + s * l1 - 4 * flight.bridge * s * (1 - s);
    const yawDelta = flight.yawDelta ?? shortestYawDelta(a.yaw, b.yaw);
    return {
        pose: {
            center: [
                a.center[0] + (b.center[0] - a.center[0]) * s,
                a.center[1] + (b.center[1] - a.center[1]) * s,
                a.center[2] + (b.center[2] - a.center[2]) * s,
            ],
            zoom: clamp(2 ** logZ, ZOOM_MIN, ZOOM_MAX),
            yaw: a.yaw + yawDelta * s,
            pitch: clamp(a.pitch + (b.pitch - a.pitch) * s, -Math.PI / 2, Math.PI / 2),
        },
        done: false,
        u,
    };
}

// 单个（场 × 子模式）的独立镜头控制器：姿态、可打断飞行、历史栈、LOD 状态。
export function createCameraController(initialPose, { extent = 1 } = {}) {
    const home = clonePose(initialPose);
    let pose = clonePose(home);
    let lod = stepLod(pose.zoom, 0);
    let flight = null;
    let pausedAt = null;
    let lastWheelAt = -Infinity;
    const history = [];

    function snapshot(meta = null) {
        return { pose: clonePose(pose), lod, meta: meta ? { ...meta } : null };
    }

    function pushHistory(meta = null, { wheel = false, now = 0 } = {}) {
        if (wheel) {
            if (now - lastWheelAt <= WHEEL_MERGE_MS) {
                lastWheelAt = now;
                return false;
            }
            lastWheelAt = now;
        } else {
            lastWheelAt = -Infinity;
        }
        history.push(snapshot(meta));
        if (history.length > HISTORY_LIMIT) history.shift();
        return true;
    }

    function popHistory() {
        lastWheelAt = -Infinity;
        return history.pop() ?? null;
    }

    function clearHistory() {
        history.length = 0;
        lastWheelAt = -Infinity;
    }

    function cancelFlight() {
        if (!flight) return false;
        flight = null;
        pausedAt = null;
        return true;
    }

    function setPose(next) {
        cancelFlight();
        pose = clonePose(next);
        lod = stepLod(pose.zoom, lod);
        return pose;
    }

    function startFlight(target, { preset = 'focus', duration, now = 0, reducedMotion = false, onArrive = null } = {}) {
        cancelFlight();
        const from = clonePose(pose);
        const to = clonePose({
            center: target.center ?? from.center,
            zoom: target.zoom ?? from.zoom,
            yaw: target.yaw ?? from.yaw,
            pitch: target.pitch ?? from.pitch,
        });
        const dist = Math.hypot(to.center[0] - from.center[0], to.center[1] - from.center[1], to.center[2] - from.center[2]);
        const distNorm = dist / Math.max(1e-6, extent);
        const ms = reducedMotion ? 0 : (duration ?? flightDuration(preset, { distNorm, z0: from.zoom, z1: to.zoom, reducedMotion }));
        if (ms <= 0) {
            pose = to;
            lod = stepLod(pose.zoom, lod);
            if (onArrive) onArrive(pose);
            return false;
        }
        flight = {
            from,
            to,
            t0: now,
            duration: ms,
            bridge: logZoomBridge(distNorm, from.zoom, to.zoom),
            yawDelta: shortestYawDelta(from.yaw, to.yaw),
            onArrive,
        };
        return true;
    }

    function step(now) {
        if (!flight) return false;
        if (pausedAt != null) return true;
        const { pose: next, done } = sampleFlight(flight, now);
        pose = next;
        lod = stepLod(pose.zoom, lod);
        if (done) {
            const cb = flight.onArrive;
            flight = null;
            pausedAt = null;
            if (cb) cb(pose);
            return false;
        }
        return true;
    }

    function finishFlight() {
        if (!flight) return false;
        const to = clonePose(flight.to);
        const cb = flight.onArrive;
        flight = null;
        pausedAt = null;
        pose = to;
        lod = stepLod(pose.zoom, lod);
        if (cb) cb(pose);
        return true;
    }

    function pause(now) {
        if (flight && pausedAt == null) pausedAt = now;
    }

    function resume(now) {
        if (flight && pausedAt != null) {
            flight.t0 += Math.max(0, now - pausedAt);
            pausedAt = null;
        }
    }

    return {
        home: () => clonePose(home),
        pose: () => pose,
        lod: () => lod,
        setLod(next) { lod = next; },
        isFlying: () => flight != null,
        historyLength: () => history.length,
        snapshot,
        pushHistory,
        popHistory,
        clearHistory,
        setPose,
        startFlight,
        step,
        finishFlight,
        cancelFlight,
        pause,
        resume,
    };
}
