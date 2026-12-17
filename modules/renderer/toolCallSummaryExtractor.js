// modules/renderer/toolCallSummaryExtractor.js

const META_KEYS = new Set([
    'maid',
    'valet',
    'tool_name',
    'archery',
    'ink',
    'river',
    'timely_contact',
    'tool_password',
    'command_unused'
]);

const ACTION_KEYS = new Set(['command', 'action', 'method', 'op', 'mode']);

const TARGET_KEY_PRIORITY = [
    'filepath',
    'path',
    'directorypath',
    'sourcepath',
    'destinationpath',
    'target',
    'url',
    'query',
    'function_name',
    'targettool',
    'topic_id',
    'taskid',
    'id',
    'title',
    'prompt',
    'jev',
    'command',
    'content',
    'message'
];

const KEY_LABELS = {
    command: '指令',
    action: '动作',
    method: '方法',
    op: '操作',
    mode: '模式',
    filepath: '文件',
    path: '路径',
    directorypath: '目录',
    sourcepath: '源路径',
    destinationpath: '目标路径',
    target: '目标',
    url: '地址',
    query: '查询',
    function_name: '函数',
    targettool: '目标工具',
    topic_id: '话题',
    taskid: '任务ID',
    hostid: '主机',
    lines: '行范围',
    title: '标题',
    prompt: '提示词',
    jev: 'JEV',
    content: '内容',
    file_pattern: '文件匹配',
    is_regex: '正则',
    is_long_running: '长任务'
};

function stripNumericSuffix(key) {
    return String(key || '').replace(/\d+$/u, '');
}

function normalizeKey(key) {
    return stripNumericSuffix(key).trim().toLowerCase();
}

function labelForKey(key) {
    const clean = String(key || '').trim();
    const norm = normalizeKey(clean);
    const base = KEY_LABELS[norm];
    if (!base) return clean;
    const suffixMatch = /(\d+)$/u.exec(clean);
    return suffixMatch ? `${base}${suffixMatch[1]}` : base;
}

function parseLooseJsonObject(raw) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return raw;
    }
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{')) return null;

    try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
        }
    } catch {
        // 对录盘截断或不完整 JSON 使用前缀键值扫描
    }

    const extracted = {};
    const stringPairRe = /"([^"\\]{1,64})"\s*:\s*"((?:[^"\\]|\\.)*)(?:"|$)/gu;
    let m;
    while ((m = stringPairRe.exec(trimmed)) !== null) {
        const k = m[1];
        if (!k || k in extracted) continue;
        let v = m[2];
        try {
            v = JSON.parse(`"${v}"`);
        } catch {
            v = v.replace(/\\n/g, ' ').replace(/\\"/g, '"');
        }
        extracted[k] = v;
    }
    const primitivePairRe = /"([^"\\]{1,64})"\s*:\s*(true|false|null|-?\d+(?:\.\d+)?)(?=\s*[,}\n\r]|$)/gu;
    while ((m = primitivePairRe.exec(trimmed)) !== null) {
        const k = m[1];
        if (!k || k in extracted) continue;
        if (m[2] === 'true') extracted[k] = true;
        else if (m[2] === 'false') extracted[k] = false;
        else if (m[2] === 'null') extracted[k] = null;
        else extracted[k] = Number(m[2]);
    }
    return Object.keys(extracted).length > 0 ? extracted : null;
}

function unwrapArgumentsObject(callContent) {
    const outer = parseLooseJsonObject(callContent);
    if (!outer) return null;

    if ('arguments' in outer && outer.arguments != null) {
        if (typeof outer.arguments === 'object' && !Array.isArray(outer.arguments)) {
            return outer.arguments;
        }
        if (typeof outer.arguments === 'string') {
            const inner = parseLooseJsonObject(outer.arguments);
            if (inner) return inner;
        }
    }
    return outer;
}

function formatCompactValue(val, keyNorm = '', maxLen = 48) {
    if (val === null || val === undefined) return '';
    let str;
    if (typeof val === 'string') {
        str = val.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
    } else if (typeof val === 'number' || typeof val === 'boolean') {
        str = String(val);
    } else if (Array.isArray(val)) {
        str = `[${val.length} 项]`;
    } else if (typeof val === 'object') {
        const keys = Object.keys(val);
        str = keys.length ? `{${keys.slice(0, 3).join(', ')}}` : '{}';
    } else {
        str = String(val);
    }
    if (!str) return '';

    if (
        (keyNorm === 'filepath' || keyNorm === 'path' || keyNorm === 'directorypath' || keyNorm === 'sourcepath' || keyNorm === 'destinationpath')
        && (str.includes('/') || str.includes('\\'))
    ) {
        const segments = str.split(/[\\/]+/u).filter(Boolean);
        if (segments.length >= 2) {
            const tail = segments.slice(-2).join('/');
            if (tail.length <= maxLen) return segments.length > 2 ? `…/${tail}` : tail;
        }
    }

    if (str.length > maxLen) {
        return `${str.slice(0, Math.max(1, maxLen - 1))}…`;
    }
    return str;
}

function stringifyFullValue(val) {
    if (val === null || val === undefined) return '';
    if (typeof val === 'string') return val;
    if (typeof val === 'number' || typeof val === 'boolean') return String(val);
    try {
        return JSON.stringify(val);
    } catch {
        return String(val);
    }
}

function isShortActionIdentifier(value) {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 32) return false;
    return !/[\s/\\:;{}[\]()]/u.test(trimmed);
}

export function extractToolCallHighlights(callContent, rawToolName = '', { maxChips = 6, maxHeadlineLen = 44 } = {}) {
    const argsObj = unwrapArgumentsObject(callContent);
    if (!argsObj) {
        if (typeof callContent === 'string') {
            const plain = formatCompactValue(callContent, '', maxHeadlineLen);
            return {
                headline: plain || String(rawToolName || '').trim(),
                chips: []
            };
        }
        return {
            headline: String(rawToolName || '').trim(),
            chips: []
        };
    }

    const entries = [];
    for (const [rawKey, val] of Object.entries(argsObj)) {
        if (val === undefined || val === null || val === '') continue;
        const norm = normalizeKey(rawKey);
        if (META_KEYS.has(norm)) continue;
        entries.push({ rawKey, norm, val });
    }

    if (!entries.length) {
        return {
            headline: String(rawToolName || '').trim(),
            chips: []
        };
    }

    // 识别短动作动词（仅当为无空格标识符且还有其他业务参数时作为动作前缀）
    let actionEntry = null;
    if (entries.length > 1) {
        actionEntry = entries.find(e => ACTION_KEYS.has(e.norm) && isShortActionIdentifier(e.val)) || null;
    }

    // 挑选最有信息量的目标字段
    let targetEntry = null;
    for (const prioKey of TARGET_KEY_PRIORITY) {
        const found = entries.find(e => e !== actionEntry && e.norm === prioKey);
        if (found) {
            targetEntry = found;
            break;
        }
    }
    if (!targetEntry) {
        targetEntry = entries.find(e => e !== actionEntry && (typeof e.val === 'string' || typeof e.val === 'number' || typeof e.val === 'boolean'))
            || entries.find(e => e !== actionEntry)
            || actionEntry;
    }

    const actionText = actionEntry ? formatCompactValue(actionEntry.val, actionEntry.norm, 24) : '';
    const targetText = targetEntry ? formatCompactValue(targetEntry.val, targetEntry.norm, maxHeadlineLen) : '';
    let headline = '';
    if (actionText && targetText && actionEntry !== targetEntry) {
        headline = `${actionText} · ${targetText}`;
    } else {
        headline = targetText || actionText || String(rawToolName || '').trim();
    }
    if (headline.length > maxHeadlineLen + 16) {
        headline = `${headline.slice(0, maxHeadlineLen + 15)}…`;
    }

    // 参数芯片按优先级排列（动作 -> 目标优先键 -> 其余字段），上限 maxChips
    const rankOf = (entry) => {
        if (entry === actionEntry) return -2;
        const prioIdx = TARGET_KEY_PRIORITY.indexOf(entry.norm);
        if (prioIdx !== -1) return prioIdx;
        return 1000;
    };
    const sorted = entries.slice().sort((a, b) => rankOf(a) - rankOf(b));
    const chips = sorted.slice(0, maxChips).map(entry => ({
        key: entry.rawKey,
        label: labelForKey(entry.rawKey),
        value: formatCompactValue(entry.val, entry.norm, 56),
        fullValue: stringifyFullValue(entry.val)
    })).filter(c => c.value);

    return { headline, chips };
}
