// Display lexer only: never repair or parse an unfinished object.
export function createDraftDecoder() {
    let quoted = false, escape = '';
    return chunk => {
        let out = '';
        for (const ch of chunk) {
            if (escape) {
                escape += ch;
                if (/^\\u[0-9a-f]{0,3}$/i.test(escape) && escape[1] === 'u') continue;
                const decoded = { n: '\n', r: '\r', t: '\t', '"': '"', '/': '/', '\\': '\\' };
                out += escape.length === 2 ? decoded[ch] ?? escape
                    : /^\\u[0-9a-f]{4}$/i.test(escape) ? String.fromCharCode(parseInt(escape.slice(2), 16)) : escape;
                escape = '';
            } else if (quoted && ch === '\\') escape = ch;
            else {
                if (ch === '"') quoted = !quoted;
                out += ch;
            }
        }
        return out;
    };
}

export function createDraftView(document, interrupted = false) {
    const root = document.createElement('div');
    root.className = 'fc-draft';
    const cards = new Map();
    function append({ parts, replace }) {
        for (const part of parts) {
            const index = part?.index;
            if (!Number.isSafeInteger(index) || index < 0 || index >= 1024) continue;
            let card = cards.get(index);
            if (!card) {
                const box = document.createElement('section');
                box.style.cssText = 'padding:10px;margin:6px 0;border:1px solid var(--border-color);border-radius:9px;overflow-wrap:anywhere';
                const label = document.createElement('strong');
                const pre = document.createElement('pre');
                pre.style.cssText = 'white-space:pre-wrap;max-height:22em;overflow:auto';
                const text = document.createTextNode('');
                pre.append(text);
                box.append(label, pre);
                root.append(box);
                card = { label, text, pre, box, name: '', decode: createDraftDecoder() };
                cards.set(index, card);
            }
            if (typeof part.name === 'string') card.name = (replace ? '' : card.name) + part.name;
            card.label.textContent = `${card.name || 'FC'} #${index + 1} · ${interrupted ? '参数接收中断' : '参数生成中'}`;
            if (typeof part.arguments !== 'string') continue;
            if (replace) { card.text.data = ''; card.decode = createDraftDecoder(); }
            card.text.appendData(card.decode(part.arguments));
            if (interrupted) {
                const details = document.createElement('details');
                const summary = document.createElement('summary');
                summary.textContent = '查看原始参数';
                const raw = card.pre.cloneNode(false);
                raw.textContent = part.arguments;
                details.append(summary, raw);
                card.box.append(details);
            }
        }
    }
    return { root, append };
}