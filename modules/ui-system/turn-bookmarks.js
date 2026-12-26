const palette = new Map([
    ['#ff647c', '珊瑚红'], ['#ffa34d', '琥珀橙'], ['#ffd34d', '金黄'],
    ['#42d6a4', '薄荷绿'], ['#55aaff', '天空蓝'], ['#bb91ff', '星云紫']
]);
const lastColorKey = 'vcp.turnMarks.v1:last';

export function mountTurnBookmarks(root, getScope, hasTurn, repaint, io) {
    const doc = root.ownerDocument;
    const win = doc.defaultView;
    let scope, marks, closePicker, disposed = false, generation = 0;
    let writes = Promise.resolve();
    async function sync(next) {
        if (scope === next) return;
        closePicker?.();
        scope = next;
        marks = null;
        const token = ++generation;
        if (!scope) return;
        try {
            await writes;
            if (disposed || token !== generation) return;
            const rows = await io.read(JSON.parse(next));
            if (disposed || token !== generation) return;
            marks = new Map(Object.entries(rows).filter(([, color]) => palette.has(color)));
            repaint();
        } catch (error) {
            if (!disposed && token === generation) io.error(error);
        }
    }

    function forTurn(id) {
        const key = scope, token = generation;
        const valid = () => key && key === scope && key === getScope()
            && marks && !disposed && token === generation && hasTurn(id);
        if (!valid() || !id || /^(outline:|mounted:|idx-\d+$)/.test(id)) return null;
        let last;
        try { last = win.localStorage.getItem(lastColorKey); } catch { /* 偏好不可用时用金色 */ }
        const topicMarks = marks;
        const color = topicMarks.get(id);
        const quick = palette.has(last) ? last : '#ffd34d';
        function save(selected) {
            closePicker?.();
            if (!valid()) return;
            if (selected) {
                try { win.localStorage.setItem(lastColorKey, selected); } catch { /* 偏好不影响书签写入 */ }
            }
            writes = writes.then(async () => {
                // 快速连点时，在队列内按原话题上一次成功的写入结果切换。
                const value = selected ?? (topicMarks.has(id) ? null : quick);
                await io.write(JSON.parse(key), id, value);
                if (value) topicMarks.set(id, value);
                else topicMarks.delete(id);
                if (!disposed && token === generation) repaint();
            }).catch(error => { if (!disposed) io.error(error); });
        }
        function pick(event) {
            if (!valid()) return;
            closePicker?.();
            const panel = doc.createElement('div');
            panel.className = 'vcp-turn-palette';
            panel.setAttribute('role', 'group');
            panel.setAttribute('aria-label', '楼层标记颜色');
            for (const [value, name] of palette) {
                const dot = doc.createElement('button');
                dot.type = 'button';
                dot.title = name;
                dot.setAttribute('aria-label', name);
                dot.setAttribute('aria-pressed', String(value === (color || quick)));
                dot.style.backgroundColor = value;
                dot.onclick = () => save(value);
                panel.append(dot);
            }
            doc.body.append(panel);
            panel.style.left = `${Math.max(4, Math.min(event.clientX, win.innerWidth - panel.offsetWidth - 6))}px`;
            panel.style.top = `${Math.max(4, Math.min(event.clientY, win.innerHeight - panel.offsetHeight - 6))}px`;
            const ctrl = new win.AbortController();
            const options = { capture: true, signal: ctrl.signal };
            closePicker = () => { ctrl.abort(); panel.remove(); closePicker = null; };
            doc.addEventListener('pointerdown', e => { if (!panel.contains(e.target)) closePicker(); }, options);
            doc.addEventListener('keydown', e => { if (e.key === 'Escape') closePicker(); }, options);
            // 不捕获子元素的 blur：导轨移焦到色块时，click 尚未发生。
            win.addEventListener('blur', closePicker, { signal: ctrl.signal });
        }
        return { pick, toggle: () => save() };
    }

    return {
        sync, forTurn, color: id => marks?.get(id),
        dispose() {
            closePicker?.();
            disposed = true;
        }
    };
}