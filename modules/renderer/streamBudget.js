export function frameBudget(chars, minimum, final, flush) {
    if (flush) return Infinity;
    return Math.max(Number(minimum) || 1, Math.ceil(chars / (final ? 8 : 15)), final ? 80 : 1);
}

// Projection only. Per-slot order matters, inter-slot arrival order does not.
export function createPreviewQueue() {
    const lanes = new Map();
    let chars = 0;
    return {
        get chars() { return chars; },
        push(packet) {
            for (const part of packet.parts) {
                const i = part?.index;
                if (!Number.isSafeInteger(i) || i < 0 || i >= 1024) continue;
                const lane = lanes.get(i) ?? { parts: [], head: 0 };
                // Replace 只覆盖实际提供的字段。已经切出首片的元数据不能重放。
                if (packet.replace && lane.head < lane.parts.length) {
                    const args = typeof part.arguments === 'string';
                    const name = typeof part.name === 'string';
                    const keep = [];
                    let pendingName = '', replaceName = false, id;
                    for (let j = lane.head; j < lane.parts.length; j++) {
                        const old = lane.parts[j];
                        if (!old.offset) {
                            if (old.part.id) id = old.part.id;
                            if (!name && typeof old.part.name === 'string') {
                                if (old.replace) { pendingName = ''; replaceName = true; }
                                pendingName += old.part.name;
                            }
                        }
                        if (!args && typeof old.part.arguments === 'string') {
                            old.part = { index: i, arguments: old.text };
                            keep.push(old);
                        } else chars -= old.text.length - old.offset || 1;
                    }
                    if (pendingName || replaceName || (id && !part.id)) {
                        const meta = { index: i };
                        if (id && !part.id) meta.id = id;
                        if (pendingName || replaceName) meta.name = pendingName;
                        keep.unshift({ part: meta, text: '', offset: 0, replace: replaceName });
                        chars++;
                    }
                    lane.parts = keep;
                    lane.head = 0;
                }
                const text = typeof part.arguments === 'string' ? part.arguments : '';
                lane.parts.push({ part, text, replace: !!packet.replace, offset: 0 });
                chars += text.length || 1;
                lanes.set(i, lane);
            }
        },
        take(budget) {
            const out = [];
            let count = lanes.size;
            while (count-- && budget > 0) {
                const [i, lane] = lanes.entries().next().value;
                lanes.delete(i);
                let quota = Math.ceil(budget / (count + 1));
                while (quota > 0 && lane.head < lane.parts.length) {
                    const item = lane.parts[lane.head];
                    const { part, text, replace, offset } = item;
                    let end = Math.min(text.length, offset + quota);
                    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end++;
                    const cost = end - offset || 1;
                    const delta = offset ? { index: i } : { ...part };
                    if (typeof part.arguments === 'string') delta.arguments = text.slice(offset, end);
                    out.push({ parts: [delta], replace: !offset && replace });
                    chars -= cost; budget -= cost; quota -= cost;
                    item.offset = end;
                    if (end === text.length) lane.parts[lane.head++] = null;
                }
                if (lane.head < lane.parts.length) {
                    if (lane.head > 128 && lane.head * 2 > lane.parts.length) {
                        lane.parts.splice(0, lane.head); lane.head = 0;
                    }
                    lanes.set(i, lane);
                }
            }
            return out;
        }
    };
}
