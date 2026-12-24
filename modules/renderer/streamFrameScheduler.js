export const STREAM_FRAME_BUDGET_MS = 8;
const NEAR_MARGIN = '800px';

// 同一窗口里的所有流式表面（主聊天、侧聊）记同一本账：一帧内的 rAF 回调收到同一个时间戳。
const windowFrames = new WeakMap();
export function claimStreamFrame(win, timestamp, budgetMs = STREAM_FRAME_BUDGET_MS) {
    let frame = windowFrames.get(win);
    if (frame?.timestamp !== timestamp) windowFrames.set(win, frame = { timestamp, spent: 0 });
    return {
        get exhausted() { return frame.spent >= budgetMs; },
        spend(ms) { frame.spent += ms; },
    };
}

/**
 * 每条流离视口多远：0 视口内，1 近屏，2 离屏。还没量到的一律按可见处理。
 * 只用 IntersectionObserver，不主动读几何，也就不会触发排版。
 */
export function createStreamViewport(win, onNear) {
    const items = new Map();
    const tiers = new WeakMap();
    const Observer = win?.IntersectionObserver;
    if (typeof Observer !== 'function') return null;
    const watch = (key, options) => new Observer(entries => {
        for (const { target, isIntersecting } of entries) {
            const state = tiers.get(target);
            if (!state) continue;
            state[key] = isIntersecting;
            if (key === 'near' && isIntersecting) onNear(state.id);
        }
    }, options);
    // root 用整个视口：折叠或隐藏的面板同样算离屏；scrollMargin 才能越过滚动容器的裁剪向外预热。
    const observers = [watch('visible', {}), watch('near', { scrollMargin: NEAR_MARGIN })];
    const forget = item => { tiers.delete(item); for (const observer of observers) observer.unobserve(item); };
    return {
        /** 返回 true 表示同一消息换了节点：旧等级作废，新节点按可见处理，等观察器重新判定。 */
        observe(id, item) {
            const key = String(id);
            const previous = items.get(key);
            if (previous === item) return false;
            if (previous) forget(previous);
            items.set(key, item);
            tiers.set(item, { id, visible: true, near: true });
            for (const observer of observers) observer.observe(item);
            return Boolean(previous);
        },
        tier(id) {
            const state = tiers.get(items.get(String(id)));
            return !state || state.visible ? 0 : state.near ? 1 : 2;
        },
        release(id) {
            const item = items.get(String(id));
            if (item) forget(item);
            items.delete(String(id));
        },
        dispose() { for (const observer of observers) observer.disconnect(); items.clear(); },
    };
}
