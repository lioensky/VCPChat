const labels = { system: '系统提示', archive: '存档', message: '消息', tool: '工具', image: '图片', other: '其他' };
const valid = n => Number.isSafeInteger(n) && n >= 0;

function sanitizeAudit(raw) {
    if (!Array.isArray(raw?.items)) return;
    const items = [];
    for (const item of raw.items.slice(0, 200)) {
        if (typeof item?.kind !== 'string' || !Object.hasOwn(labels, item.kind)) continue;
        const row = { kind: item.kind };
        for (const key of ['round', 'count', 'chars', 'tokensEstimate', 'width', 'height']) {
            if (valid(item[key])) row[key] = item[key];
        }
        if (typeof item.source === 'string' && /^消息 \d{1,10}$/.test(item.source)) row.source = item.source;
        if (item.kind === 'tool' && typeof item.name === 'string' && /^[a-zA-Z_][\w-]{0,63}$/.test(item.name)) row.name = item.name;
        items.push(row);
    }
    if (items.length) return { items, truncated: raw.truncated === true || raw.items.length > 200 };
}

function checkpoint(raw) {
    if (!valid(raw?.tokensBefore) || !valid(raw.tokensAfter)) return;
    const result = { tokensBefore: raw.tokensBefore, tokensAfter: raw.tokensAfter };
    for (const key of ['triggerTokens', 'waitTokens']) {
        if (valid(raw[key]) && raw[key]) result[key] = raw[key];
    }
    const keys = ['system', 'archive', 'retained', 'tail'];
    if (keys.every(key => valid(raw.tokenParts?.[key]))) {
        result.tokenParts = Object.fromEntries(keys.map(key => [key, raw.tokenParts[key]]));
    }
    return result;
}

// Keep the last request, not the sum of tool rounds. Do not change the history
// anchor used by send preflight: this report describes a server-side projection.
export function createPressureReports(win) {
    const cache = new Map();
    const keyFor = (agent, topic) => `vcp.pressure:${JSON.stringify([agent, topic])}`;
    function get(agent, topic) {
        const key = keyFor(agent, topic);
        if (!cache.has(key)) {
            let value;
            try { value = JSON.parse(win.localStorage.getItem(key)); } catch { /* optional storage */ }
            cache.set(key, typeof value?.messageId === 'string' && valid(value.total) ? {
                messageId: value.messageId, total: value.total, estimated: value.estimated === true,
                input: valid(value.input) ? value.input : undefined,
                audit: sanitizeAudit(value.audit), checkpoint: checkpoint(value.checkpoint),
            } : null);
        }
        return cache.get(key);
    }
    function accept({ context, messageId, type, chunk }, offset) {
        if (type !== 'data' || !messageId || !context?.agentId || !context.topicId || context.groupId || context.isGroupMessage || context.isGuestMessage) return;
        const { agentId, topicId } = context;
        const previous = get(agentId, topicId);
        const usage = chunk?.usage;
        const rawInput = usage?.prompt_tokens ?? usage?.input_tokens ?? usage?.inputTokens;
        const rawOutput = usage?.completion_tokens ?? usage?.output_tokens ?? usage?.outputTokens;
        const hasFreshInput = valid(rawInput) && rawInput > 0 && !usage?.estimated;
        const canMergeSplitOutput = !hasFreshInput && !usage?.estimated
            && (rawInput === undefined || rawInput === 0)
            && valid(rawOutput)
            && previous?.messageId === messageId && !previous.estimated && valid(previous.input) && previous.input > 0;
        const reported = hasFreshInput || canMergeSplitOutput;
        const cp = checkpoint(chunk?.vcp_checkpoint);
        if (!reported && !cp) return;
        const duplicate = cp && previous?.checkpoint && JSON.stringify(cp) === JSON.stringify(previous.checkpoint);
        if (duplicate && !reported) return;
        const input = hasFreshInput ? rawInput : (canMergeSplitOutput ? previous.input : undefined);
        const prevOutput = canMergeSplitOutput ? Math.max(0, (previous.total || 0) - previous.input) : 0;
        const output = valid(rawOutput) ? (canMergeSplitOutput ? Math.max(prevOutput, rawOutput) : rawOutput) : prevOutput;
        const sameRequest = previous?.messageId === messageId && previous.input === input && !cp;
        const report = {
            messageId, offset, checkpoint: cp || previous?.checkpoint, estimated: !reported,
            total: reported ? input + output : cp.tokensAfter,
            input: reported ? input : undefined,
            audit: reported ? sanitizeAudit(chunk.vcp_input_audit) ?? ((sameRequest || canMergeSplitOutput) ? previous.audit : undefined) : undefined,
        };
        const key = keyFor(agentId, topicId);
        cache.set(key, report);
        try { win.localStorage.setItem(key, JSON.stringify(report)); } catch { /* memory only */ }
        return { report, applied: cp && !duplicate };
    }
    return { get, accept };
}

export function renderInputSources(root, bar, report, format) {
    if (root.report === report) return;
    root.report = report;
    root.replaceChildren();
    bar.replaceChildren();
    root.hidden = true;
    if (!report) return;
    const doc = root.ownerDocument;
    const node = (tag, text) => {
        const el = doc.createElement(tag);
        if (text) el.textContent = text;
        return el;
    };
    const parts = report.estimated && report.checkpoint?.tokenParts;
    const items = parts ? Object.entries(parts).map(([kind, tokensEstimate]) => ({ kind, tokensEstimate })) : report.audit?.items;
    if (!items?.length) return;
    root.hidden = false;
    const groups = new Map();
    for (const item of items) {
        const group = groups.get(item.kind) || { count: 0, rows: [] };
        group.count += item.count || 1;
        group.rows.push(item);
        if (valid(item.tokensEstimate)) group.tokens = (group.tokens || 0) + item.tokensEstimate;
        groups.set(item.kind, group);
    }
    const sum = [...groups.values()].reduce((n, g) => n + (g.tokens || 0), 0);
    const total = report.input ?? report.total;
    const scale = Math.max(sum, total, 1);
    root.append(node('div', `${parts ? '存档生效后' : '最近输入'} · 估算占比${report.audit?.truncated ? ' · 仅列部分' : ''}`));
    if (total > sum) groups.set('unknown', { tokens: total - sum, rows: [] });
    const names = { ...labels, retained: '保留原文', tail: '后续消息', unknown: '未归类' };
    for (const [kind, group] of groups) {
        const expandable = kind === 'tool' || kind === 'image';
        const row = node(expandable ? 'details' : 'div');
        const line = node(expandable ? 'summary' : 'div');
        line.dataset.kind = kind;
        const ratio = group.tokens / scale;
        const count = !parts && group.count ? ` ×${group.count}` : '';
        line.append(node('span', names[kind] + count), node('span', group.tokens == null ? '未计量' : `≈${format(Math.round(ratio * total))} · ${(ratio * 100).toFixed(1)}%`));
        row.append(line);
        if (expandable) for (const item of group.rows) {
            row.append(node('div', [item.name, item.round != null && `第${item.round}轮`, item.source,
                item.width && item.height && `${item.width}×${item.height}`, item.chars && `${item.chars} 字符`,
                valid(item.tokensEstimate) && `约 ${format(item.tokensEstimate)} tokens`].filter(Boolean).join(' · ') || names[kind]));
        }
        if (ratio > 0) {
            const segment = node('span');
            segment.dataset.kind = kind;
            segment.style.flex = String(group.tokens);
            bar.append(segment);
        }
        root.append(row);
    }
}
