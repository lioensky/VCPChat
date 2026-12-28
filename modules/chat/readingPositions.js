// 各话题上次读到的位置。只存话题键、消息编号和首条可见消息离视口顶端的距离，不存正文。
const STORAGE_KEY = 'vcpchat.readingPositions.v1';
const LIMIT = 32;

function cleanAnchor(value) {
    if (!value) return null;
    const { tail, id, lastId, offset } = value;
    if (![tail, id, lastId].every(part => typeof part === 'string' && part.length > 0 && part.length <= 512)) {
        return null;
    }
    if (!Number.isFinite(offset) || Math.abs(offset) > 34_000_000) return null;
    return { tail, id, lastId, offset };
}

function loadPositions(view) {
    const positions = new Map();
    try {
        const entries = JSON.parse(view?.localStorage.getItem(STORAGE_KEY) || '[]');
        if (!Array.isArray(entries)) return positions;
        for (const entry of entries.slice(-LIMIT)) {
            if (!Array.isArray(entry)) continue;
            const [key, value] = entry;
            const anchor = cleanAnchor(value);
            if (typeof key === 'string' && key.length <= 2048 && anchor) positions.set(key, anchor);
        }
    } catch {
        // 存储不可用或记录损坏时从空开始。
    }
    return positions;
}

/**
 * capture 在滚动停下、窗口隐藏和页面卸载时各调一次，强制退出时也不丢最后的位置。
 */
export function createReadingPositionStore(root, capture) {
    const doc = root?.ownerDocument;
    const view = doc?.defaultView;
    const port = root?.closest?.('.chat-messages-container');
    const positions = loadPositions(view);

    function save(key, value) {
        const anchor = cleanAnchor(value);
        const removed = positions.delete(key);
        if (anchor) {
            positions.set(key, anchor);
            if (positions.size > LIMIT) positions.delete(positions.keys().next().value);
        } else if (!removed) {
            return;
        }
        try {
            if (positions.size) view?.localStorage.setItem(STORAGE_KEY, JSON.stringify([...positions]));
            else view?.localStorage.removeItem(STORAGE_KEY);
        } catch {
            // 本地存储不可写时，本次运行仍可续读。
        }
    }

    const onVisibilityChange = () => { if (doc.hidden) capture(); };
    port?.addEventListener('scrollend', capture);
    doc?.addEventListener('visibilitychange', onVisibilityChange);
    view?.addEventListener('beforeunload', capture);

    return {
        get: key => positions.get(key),
        save,
        dispose() {
            port?.removeEventListener('scrollend', capture);
            doc?.removeEventListener('visibilitychange', onVisibilityChange);
            view?.removeEventListener('beforeunload', capture);
        },
    };
}
