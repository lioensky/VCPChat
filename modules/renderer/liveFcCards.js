import { createHostedToolCallCard } from './hostedToolCallRendering.js';
import { renderDailyNoteCard } from './dailyNoteCard.js';
import { createDraftDecoder } from './fcDraft.js';

// Only top-level fields select a presentation. Nested values stay literal.
function fields() {
    const rows = [], values = Object.create(null);
    let depth = 0, quote = false, escaped = false, mode = 'start', key = '', row, decode;
    function push(chunk) {
        for (const c of chunk) {
            if (quote) {
                const end = !escaped && c === '"';
                escaped = !escaped && c === '\\';
                if (mode === 'key') {
                    if (end) mode = 'colon'; else key += decode(c);
                } else if (mode === 'string') {
                    if (end) { mode = 'done'; row.closed = true; } else row.value += decode(c);
                } else if (row) row.value += c;
                if (end) quote = false;
                continue;
            }
            if (depth === 1 && (c === ',' || c === '}')) {
                mode = 'next'; row = null;
                if (c === '}') depth--;
                continue;
            }
            if (depth === 1 && mode === 'colon' && c === ':') { mode = 'value'; continue; }
            if (depth === 1 && mode === 'value' && /\S/.test(c)) {
                row = values[key] = { key, value: '', offset: 0 };
                rows.push(row);
                mode = c === '"' ? 'string' : 'literal';
            }
            if (c === '"') {
                quote = true;
                if (mode === 'next' && depth === 1) { key = ''; mode = 'key'; }
                if (mode === 'key' || mode === 'string') { decode = createDraftDecoder(); decode('"'); continue; }
            }
            if (c === '{' || c === '[') { if (++depth === 1) mode = 'next'; }
            else if (c === '}' || c === ']') depth--;
            if (row && mode === 'literal') row.value += c;
        }
    }
    return { rows, push, get: key => values[key]?.closed ? values[key].value : '' };
}

function patch(box, next) {
    const open = box.classList.contains('expanded');
    const touched = box.dataset.vcpToolTouched === 'true';
    const group = box.closest('.vcp-tool-process[data-touched="true"]');
    const groupOpen = group?.querySelector('.vcp-tool-process-toggle')?.getAttribute('aria-expanded');
    for (const attr of [...box.attributes]) box.removeAttribute(attr.name);
    for (const attr of next.attributes) box.setAttribute(attr.name, attr.value);
    box.replaceChildren(...next.childNodes);
    if (next.classList.contains('vcp-tool-use-bubble')) {
        if (touched) box.dataset.fcCarry = open ? 'open' : 'closed';
        if (groupOpen) box.dataset.fcGroup = groupOpen;
        if (open) {
            box.classList.add('expanded');
            const template = box.querySelector('template');
            if (template) box.querySelector('.vcp-tool-details').append(template.content.cloneNode(true));
        }
    }
}

// Minimal inert Markdown: only headings, emphasis and inline code. Never mount HTML or URLs.
function prose(doc, node, value) {
    const line = doc.createDocumentFragment();
    const re = /^(#{1,4}) (.{1,512})$|\*\*([^*\n]{1,512})\*\*|`([^`\n]{1,512})`/gm;
    let start = 0;
    for (const m of value.matchAll(re)) {
        line.append(value.slice(start, m.index));
        const part = doc.createElement(m[4] ? 'code' : 'strong');
        part.textContent = m[2] ?? m[3] ?? m[4];
        if (m[1]) part.style.fontSize = '1.15em';
        line.append(part); start = m.index + m[0].length;
    }
    line.append(value.slice(start)); node.append(line);
}

function appendRun(node, value, animate) {
    if (!value) return;
    if (!animate || !node.isConnected || node.closest('.vcp-tool-process-body[hidden],.vcp-tool-use-bubble:not(.expanded)')) {
        node.append(value); return;
    }
    const span = node.ownerDocument.createElement('span');
    span.className = 'vcp-stream-element-fade-in';
    span.textContent = value;
    const finish = () => {
        if (span.parentNode !== node) return;
        const prev = span.previousSibling;
        if (prev?.nodeType === 3 && prev.length < 4096) { prev.appendData(value); span.remove(); }
        else span.replaceWith(value);
    };
    span.addEventListener('animationend', finish, { once: true });
    span.addEventListener('animationcancel', finish, { once: true });
    node.append(span);
    if (node.childElementCount > 128) {
        const oldest = node.querySelector(':scope > .vcp-stream-element-fade-in');
        if (oldest) oldest.replaceWith(oldest.textContent);
    }
}

function paint(doc, card, animate) {
    const { box, parser } = card, get = parser.get;
    const name = get('tool_name') || card.name || 'FC';
    const diary = name.toLowerCase() === 'dailynote';
    const update = get('command').toLowerCase() === 'update';
    const kind = diary ? JSON.stringify([update, get('valet'), get('maid'), get('folder'), get('Date'), get('fileName')]) : `tool:${name}`;
    const changed = kind !== card.kind;
    if (changed) {
        card.kind = kind;
        if (diary) {
            const t = doc.createElement('template');
            t.innerHTML = renderDailyNoteCard({ command: update ? 'update' : 'create', content: ' ', target: 'x', replace: 'x', valet: get('valet'), maid: get('maid'), folder: get('folder'), date: get('Date'), fileName: get('fileName') }, () => '');
            patch(box, t.content.firstElementChild);
        } else {
            const next = createHostedToolCallCard(doc, [{ id: '', function: { name, arguments: '{}' } }]).firstElementChild;
            next.removeAttribute('data-vcp-tool-call-id');
            next.querySelector('template').remove();
            patch(box, next);
            if (!box.dataset.fcCarry) box.classList.add('expanded');
        }
        box.dataset.fcPhase = 'streaming';
        const badge = doc.createElement('small');
        badge.textContent = ' · 参数生成中';
        badge.className = 'vcp-tool-label';
        box.querySelector('.diary-header,.diary-update-header,.vcp-tool-summary').append(badge);
    }
    // Rows are appended in order and only the last one can still grow, so an
    // unchanged card resumes from the previous frame's last row.
    const start = changed ? 0 : card.lastRow;
    card.lastRow = Math.max(0, parser.rows.length - 1);
    for (let i = start; i < parser.rows.length; i++) {
        const row = parser.rows[i];
        // Diary cards do not display metadata rows; skip them before any DOM lookup.
        if (diary && !['Content','content','target','replace','Tag','tag'].includes(row.key)) {
            row.node = null;
            continue;
        }
        if (changed || !row.node) {
            if (row.sealed) { row.value = row.sealed.join('') + row.value; row.sealed = null; }
            row.offset = 0;
            const target = diary ? box.querySelector(update ? (row.key === 'target' ? '.diary-update-before .diary-update-content' : '.diary-update-after .diary-update-content') : '.diary-content') : box.querySelector('.vcp-tool-details');
            row.node = doc.createElement(diary ? 'div' : 'pre');
            row.node.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;margin:0';
            if (!diary) row.node.append(row.key + ': ');
            target.append(row.node);
        }
        if (row.offset === row.value.length) continue;
        const chunk = row.value.slice(row.offset);
        if (diary && !update) {
            row.tail ??= doc.createElement('span');
            const added = chunk.slice(row.painted || 0);
            if (!changed && row.tail.parentNode === row.node && chunk.length <= 512 && !/[\n*`#]/.test(added) && !chunk.startsWith('#')) {
                appendRun(row.tail, added, animate);
                row.painted = chunk.length;
                continue;
            }
            row.tail.remove();
            const cut = chunk.lastIndexOf('\n') + 1 || Math.max(0, chunk.length - 512);
            if (cut) prose(doc, row.node, chunk.slice(0, cut));
            row.tail.replaceChildren(); prose(doc, row.tail, chunk.slice(cut)); row.node.append(row.tail);
            row.offset += cut;
            row.painted = chunk.length - cut;
        } else {
            appendRun(row.node, chunk, animate);
            row.offset = row.value.length;
        }
        // Keep the active tail small; retain sealed chunks for late changes of card type.
        if (row.offset >= 4096 && !['tool_name','command','valet','maid','folder','Date','fileName'].includes(row.key)) {
            (row.sealed ??= []).push(row.value.slice(0, row.offset));
            row.value = row.value.slice(row.offset); row.offset = 0;
        }
    }
    return changed;
}

export function createLiveCalls(doc) {
    const root = doc.createElement('div'), cards = new Map();
    root.className = 'fc-draft';
    function append(packets, animate = false) {
        const dirty = new Set();
        for (const packet of packets) for (const part of packet.parts) {
            const i = part?.index;
            if (!Number.isSafeInteger(i) || i < 0 || i >= 1024) continue;
            let card = cards.get(i);
            if (!card) {
                card = { box: doc.createElement('div'), parser: fields(), raw: '', name: '' };
                cards.set(i, card); root.append(card.box);
            }
            if (part.id) card.id = part.id;
            if (typeof part.name === 'string') card.name = (packet.replace ? '' : card.name) + part.name;
            if (typeof part.arguments === 'string') {
                if (packet.replace) { card.parser = fields(); card.raw = ''; card.kind = null; }
                card.raw += part.arguments; card.parser.push(part.arguments);
            }
            dirty.add(card);
        }
        let changed = false;
        for (const card of dirty) changed = paint(doc, card, animate) || changed;
        return changed;
    }
    function commit(batch, calls) {
        const remaining = new Set(cards.values());
        const nodes = [...batch.children];
        for (const [i, call] of calls.entries()) {
            let matches = [...remaining].filter(c => c.id === call.id);
            if (!matches.length) matches = [...remaining].filter(c => !c.id && c.raw === call.function.arguments);
            if (matches.length !== 1 || !nodes[i]) continue;
            const card = matches[0]; remaining.delete(card);
            patch(card.box, nodes[i]); nodes[i].replaceWith(card.box);
        }
        root.remove(); cards.clear();
    }
    return { root, append, commit };
}
