'use strict';
// 参数解析：命令名、布尔/数字/JSON、reason 必填校验、串语法（编号参数）解析。
// 所有参数名大小写不敏感（VCP 工具调用中 AI 常混用大小写）。

const STEP_FIELDS = ['op', 'start', 'end', 'lines', 'after', 'before', 'content', 'target', 'replace', 'expect', 'line', 'pick', 'symbol', 'range', 'drift', 'reason', 'todo'];
// 能单独确定“这是一步编辑”的字段；只有 content/replace/end 之类附属字段时无法自成一步。
const PRIMARY_STEP_FIELDS = ['op', 'target', 'start', 'symbol', 'lines', 'after', 'before'];
const NUMBERED_STEP_RE = new RegExp(`^(${STEP_FIELDS.join('|')})(\\d+)$`);
// 平铺形式下 reason/todo/drift 属于批次或文件级默认项，不单独挤占平铺单步槽位
const BATCH_LEVEL_FIELDS = new Set(['reason', 'todo', 'drift']);

/** 返回键名全部小写的浅拷贝，便于大小写不敏感取值。 */
function lowerKeys(args) {
    const out = {};
    for (const [k, v] of Object.entries(args || {})) {
        const key = k.toLowerCase();
        if (!(key in out)) out[key] = v;
    }
    return out;
}

function pick(args, ...names) {
    for (const name of names) {
        const v = args[name.toLowerCase()];
        if (v !== undefined && v !== null && v !== '') return v;
    }
    return undefined;
}

function str(args, ...names) {
    const v = pick(args, ...names);
    return v === undefined ? '' : String(v).trim();
}

function bool(value, fallback = false) {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value === 'boolean') return value;
    const s = String(value).trim().toLowerCase();
    if (['true', '1', 'yes', 'y', '是'].includes(s)) return true;
    if (['false', '0', 'no', 'n', '否'].includes(s)) return false;
    throw new Error(`布尔参数必须为 true 或 false：${value}`);
}

function num(value, name) {
    if (value === undefined || value === null || value === '') return undefined;
    const n = Number(value);
    if (!Number.isFinite(n)) throw new Error(`${name} 必须是数字：${value}`);
    return n;
}

function json(value, name, fallback = undefined) {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value === 'object') return value;
    try {
        return JSON.parse(String(value));
    } catch (error) {
        throw new Error(`${name} 不是有效 JSON：${error.message}`);
    }
}

/** 列表参数：JSON 数组、换行分隔或逗号分隔均可。 */
function list(value) {
    if (value === undefined || value === null || value === '') return [];
    if (Array.isArray(value)) return value.map(v => String(v).trim()).filter(Boolean);
    const s = String(value).trim();
    if (s.startsWith('[')) {
        const parsed = json(s, 'list');
        if (Array.isArray(parsed)) return parsed.map(v => String(v).trim()).filter(Boolean);
    }
    return s.split(/\r?\n|,/).map(v => v.trim()).filter(Boolean);
}

/** reason 必填：缺失时给出可直接照抄的修正提示。 */
function requireReason(args, command) {
    const reason = str(args, 'reason');
    if (!reason) {
        throw new Error(`${command} 需要 reason（本次变动的原因，一句话即可），用于记录开发脉络。请补充参数：\nreason:「始」说明为什么要做这个改动「末」`);
    }
    return reason.slice(0, 500);
}

function ownField(args, lowerName) {
    if (!args || typeof args !== 'object') return { present: false, value: undefined };
    if (Object.hasOwn(args, lowerName)) return { present: true, value: args[lowerName] };
    for (const [k, v] of Object.entries(args)) {
        if (k.toLowerCase() === lowerName) return { present: true, value: v };
    }
    return { present: false, value: undefined };
}

/**
 * 严格解析 Query 的副作用开关 commit（拒绝 truthy 误判与模糊真值字符串）：
 * - 未传入（缺键或 undefined）→ { specified: false, value: false }
 * - 布尔值 true / false，或去除首尾空白后大小写无关的 "true" / "false" → 明确布尔值
 * - 其余类型或值（含 ""、"1"、"0"、"yes"、数字、null、对象）→ 立即报错，零写盘
 */
function parseStrictCommit(args, command = 'Query') {
    const field = ownField(args, 'commit');
    if (!field.present || field.value === undefined) {
        return { specified: false, value: false };
    }
    const raw = field.value;
    if (typeof raw === 'boolean') {
        return { specified: true, value: raw };
    }
    if (typeof raw === 'string') {
        const norm = raw.trim().toLowerCase();
        if (norm === 'true') return { specified: true, value: true };
        if (norm === 'false') return { specified: true, value: false };
    }
    const got = raw === null ? 'null' : (typeof raw === 'string' ? JSON.stringify(raw) : typeof raw);
    throw new Error(`${command} 的参数 commit 必须是布尔值 true 或 false（收到 ${got}），本次未执行写入。`);
}

/**
 * 解析 Query 可选 reason 参数（仅表达审计说明，不控制是否写盘）：
 * - 未传入（缺键或 undefined）→ { provided: false, value: null }
 * - 显式传入空白字符串、null 或非字符串 → 立即报参数错误，不猜测调用意图
 * - 合法非空字符串 → { provided: true, value: trimmed.slice(0, 500) }
 */
function parseOptionalReason(args, command = 'Query') {
    const field = ownField(args, 'reason');
    if (!field.present || field.value === undefined) {
        return { provided: false, value: null };
    }
    if (typeof field.value !== 'string') {
        throw new Error(`${command} 的可选参数 reason 必须是非空字符串（收到 ${field.value === null ? 'null' : typeof field.value}）；若不提供说明请省略 reason。`);
    }
    const trimmed = field.value.trim();
    if (!trimmed) {
        throw new Error(`${command} 的可选参数 reason 不能为空白字符串；请填写修改/预演说明，或省略 reason。`);
    }
    return { provided: true, value: trimmed.slice(0, 500) };
}

/**
 * Query 入口单一可信意图解析器（Parse, don't validate）：
 * 将副作用开关 commit 与审计说明 reason 正交解耦，输出判别联合：
 * - { kind: 'commit', commit: true, commitSpecified: true, reason, reasonProvided: true, legacyReasonOnly: false }
 * - { kind: 'preview', commit: false, commitSpecified, reason, reasonProvided, legacyReasonOnly }
 */
function parseQueryIntent(args, command = 'Query') {
    const commitOpt = parseStrictCommit(args, command);
    const reasonOpt = parseOptionalReason(args, command);
    if (commitOpt.value) {
        if (!reasonOpt.provided) {
            throw new Error(`${command} 设置 commit=true 时必须填写非空字符串 reason（用于记录开发脉络），本次未执行写入。请补充参数：\nreason:「始」说明为什么要做这个改动「末」`);
        }
        return {
            kind: 'commit',
            commit: true,
            commitSpecified: true,
            reason: reasonOpt.value,
            reasonProvided: true,
            legacyReasonOnly: false,
        };
    }
    return {
        kind: 'preview',
        commit: false,
        commitSpecified: commitOpt.specified,
        reason: reasonOpt.provided ? reasonOpt.value : null,
        reasonProvided: reasonOpt.provided,
        legacyReasonOnly: !commitOpt.specified && reasonOpt.provided,
    };
}

/** 供准入/并发层判定 Query 是否请求直接写盘（与 parseStrictCommit 同源，永不误把 reason 当写门）。 */
function isQueryCommitRequested(args) {
    try {
        return parseStrictCommit(args, 'Query').value === true;
    } catch {
        return false;
    }
}

function inferOp(step) {
    if (step.op) return String(step.op).trim().toLowerCase();
    if (step.target !== undefined) return 'target';
    if (step.symbol !== undefined) return 'symbol';
    if (step.after !== undefined || step.before !== undefined) return 'insert';
    return 'replace';
}

// target 步骤省略 replace 表示删除匹配段；AI 常把 replace 写成 replacement 之类，
// 这种情况按删除执行会直接丢代码，必须报错让它改名重发。
const REPLACE_TYPO_RE = /^(replacement|replace[_-]?(?:with|text|content|code|to)|new[_-]?(?:content|text|code|string|value)|updated[_-]?(?:content|text|code)|body|code|text|patch|value)(\d*)$/i;
const TARGET_TYPO_RE = /^(old[_-]?(?:code|string|text|content)|search|find|original|source[_-]?(?:code|text|content))(\d*)$/i;
const KNOWN_TOP_FIELDS = new Set([
    'command', 'action', 'tool_name', 'projectid', 'project', 'path', 'file', 'filepath', 'files', 'edits', 'steps',
    'mode', 'drift', 'revertonsyntaxerror', 'expectedhash', 'sourcehash', 'dryrun', 'operationid',
    'maid', 'valet', 'agent', 'reason', 'todo', 'capsuleid', 'capsule', 'acceptfix', 'rename',
    'draftedits', 'draft_edits', 'draftrevision', 'draft_revision', 'slot', 'fixes',
    'ink', 'river', 'archery', 'timely_contact', 'tool_password', 'jev',
]);

function damerauLevenshtein(a, b) {
    const la = a.length;
    const lb = b.length;
    if (Math.abs(la - lb) > 2) return 99;
    const d = Array.from({ length: la + 1 }, () => new Array(lb + 1).fill(0));
    for (let i = 0; i <= la; i++) d[i][0] = i;
    for (let j = 0; j <= lb; j++) d[0][j] = j;
    for (let i = 1; i <= la; i++) {
        for (let j = 1; j <= lb; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
            if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
                d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + cost);
            }
        }
    }
    return d[la][lb];
}

function isKnownEditField(key, isTopLevel = false) {
    const low = String(key || '').toLowerCase();
    if (STEP_FIELDS.includes(low) || NUMBERED_STEP_RE.test(low)) return true;
    if (isTopLevel && (KNOWN_TOP_FIELDS.has(low) || /^fix\d+$/i.test(low))) return true;
    return false;
}

function findUnconsumedPayloadKey(source, targets, { suffix = '', isTopLevel = false } = {}) {
    if (!source || typeof source !== 'object') return null;
    for (const rawKey of Object.keys(source)) {
        const low = rawKey.toLowerCase();
        if (isKnownEditField(low, isTopLevel)) continue;
        const val = source[rawKey];
        if (val === undefined || val === null) continue;
        const mRep = low.match(REPLACE_TYPO_RE);
        if (mRep && (mRep[2] === suffix || (!suffix && !mRep[2]))) return rawKey;
        const mTar = low.match(TARGET_TYPO_RE);
        if (targets.includes('target') && mTar && (mTar[2] === suffix || (!suffix && !mTar[2]))) return rawKey;
        const stem = suffix && low.endsWith(suffix) ? low.slice(0, -suffix.length) : low;
        const matchesSuffix = !suffix || low.endsWith(suffix);
        if (matchesSuffix && targets.some(t => damerauLevenshtein(stem, t) <= 2)) {
            return rawKey;
        }
        if (typeof val === 'string' && (val.length >= 24 || val.includes('\n'))) {
            if (!suffix || low.endsWith(suffix) || !/\d+$/.test(low)) return rawKey;
        }
    }
    return null;
}

// 按行替换（start/end 或 lines）缺 content 时引擎会把这些行替换成空，也就是删掉；
// 文档里删行用 op=delete，这里多半是把 content 写成了 replace 之类，同样拒绝执行。
function rejectMissingLineContent(step, suffix = '', source = null, isTopLevel = false) {
    if (step.op === 'insert') {
        if (step.content !== undefined && step.content !== null) return;
        const misnamed = step.replace !== undefined
            ? `replace${suffix}`
            : findUnconsumedPayloadKey(source, ['content', 'replace'], { suffix, isTopLevel });
        if (misnamed) {
            throw new Error(`EditCode 插入步骤不认识正文参数 ${misnamed}，插入的新代码请写 content${suffix}。这次没有执行。`);
        }
        throw new Error(`EditCode 插入步骤需要 content${suffix}（要插入的代码），这次没有执行。`);
    }
    if (step.op !== 'replace' || step.symbol !== undefined || (step.content !== undefined && step.content !== null)) return;
    const misnamed = findUnconsumedPayloadKey(source, ['content'], { suffix, isTopLevel });
    const hint = step.replace !== undefined
        ? `，replace${suffix} 只配合 target 使用`
        : misnamed
            ? `（检测到未消费参数 ${misnamed}）`
            : '';
    throw new Error(`EditCode 按行替换需要 content${suffix}（新的代码）${hint}。省略 content${suffix} 会删掉这些行，所以这次没有执行；确实要删请用 op${suffix}=delete。`);
}

function rejectMisnamedReplace(step, source, suffix = '', isTopLevel = false) {
    if (step.op === 'target') {
        if (step.replace !== undefined && step.replace !== null) return;
        if (step.content !== undefined && step.content !== null) return;
        const badKey = findUnconsumedPayloadKey(source, ['replace', 'content'], { suffix, isTopLevel });
        if (badKey) {
            throw new Error(`EditCode 不认识参数 ${badKey}，target 的新内容请写 replace${suffix}。省略 replace${suffix} 会删除 target 匹配到的整段，所以这次没有执行。`);
        }
        return;
    }
    if (step.op === 'symbol' && (step.content === undefined || step.content === null)) {
        const badKey = findUnconsumedPayloadKey(source, ['content', 'replace'], { suffix, isTopLevel });
        if (badKey && !/^replace\d*$/i.test(badKey)) {
            throw new Error(`EditCode 按符号替换不认识参数 ${badKey}，新的完整代码块请写 content${suffix}。这次没有执行。`);
        }
    }
}

/** 平铺（不带编号）的步骤字段。 */
function flatStepOf(args) {
    const flat = {};
    for (const f of STEP_FIELDS) {
        if (BATCH_LEVEL_FIELDS.has(f)) continue;
        if (args[f] !== undefined) flat[f] = args[f];
    }
    return flat;
}

/** 是否出现了编号步骤字段（target1、content2 …）。args 需已 lowerKeys。 */
function hasNumberedSteps(args) {
    return Object.keys(args || {}).some(key => NUMBERED_STEP_RE.test(key));
}

/**
 * 解析编辑串。
 * - 编号形式：op1/start1/end1/content1、op2/target2/replace2 …（按编号升序；只要出现任一编号字段即视为串）
 *   - 容错：没有步骤 1、但写了不带编号的 target/replace（或 start/end/content 等），视为步骤 1；
 *     已有步骤 1 时混入不带编号的字段无法判断归属，直接报错（以前会被静默忽略，
 *     例如 target1 + replace 会把 target1 当成删除执行）。
 * - 平铺形式：op/start/end/content 或 target/replace（单步）
 * - edits：JSON 数组形式
 * @returns {Array<object>} 规范化步骤，step 字段为 1 起的序号；发生归一化时数组带不可枚举的 notes
 */
function parseEditSteps(args) {
    const direct = pick(args, 'edits');
    if (direct !== undefined) {
        const mixed = [
            ...Object.keys(flatStepOf(args)),
            ...Object.keys(args || {}).filter(key => NUMBERED_STEP_RE.test(key)),
        ];
        if (mixed.length) {
            throw new Error(`EditCode 同一文件内同时传入了 edits 数组与顶层步骤参数（${mixed.join(', ')}），本次未执行写入；请将所有修改步骤统一放入 edits 数组中。`);
        }
        const arr = json(direct, 'edits');
        if (!Array.isArray(arr) || !arr.length) throw new Error('edits 必须是非空 JSON 数组。');
        return arr.map((raw, i) => {
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
                throw new Error(`edits[${i}] 必须是编辑步骤对象。`);
            }
            const s = lowerKeys(raw);
            const step = { step: i + 1 };
            for (const f of STEP_FIELDS) if (s[f] !== undefined) step[f] = s[f];
            step.op = inferOp(step);
            rejectMisnamedReplace(step, raw, '', false);
            rejectMissingLineContent(step, '', raw, false);
            return step;
        });
    }

    const numbered = new Map();
    for (const [key, value] of Object.entries(args)) {
        const m = key.match(NUMBERED_STEP_RE);
        if (!m) continue;
        const n = Number(m[2]);
        if (!numbered.has(n)) numbered.set(n, {});
        numbered.get(n)[m[1]] = value;
    }
    if (numbered.size) {
        const notes = [];
        let folded = false;
        const flat = flatStepOf(args);
        const flatKeys = Object.keys(flat);
        if (flatKeys.length) {
            const first = numbered.get(1) || {};
            // 只有 reason1 / todo1 的步骤 1 不算真正存在
            const hasStep1 = Object.keys(first).some(k => !BATCH_LEVEL_FIELDS.has(k));
            const isStep = PRIMARY_STEP_FIELDS.some(f => flat[f] !== undefined);
            if (hasStep1 || !isStep) {
                throw new Error(`EditCode 编号串中混入了不带编号的参数 ${flatKeys.join(' / ')}，无法判断属于哪一步，这次没有执行。请补上编号（如 ${flatKeys.map(k => `${k}1`).join(' / ')}），或整串都改用平铺单步写法。`);
            }
            numbered.set(1, { ...flat, ...first });
            folded = true;
            notes.push(`未编号的 ${flatKeys.join('/')} 已按步骤 1 处理（等同 ${flatKeys.map(k => `${k}1`).join('/')}）`);
        }
        const steps = [...numbered.keys()].sort((a, b) => a - b).map(n => {
            const step = { step: n, ...numbered.get(n) };
            // 归一化来的步骤 1 字段本身不带编号，误名检查也按无编号进行
            const suffix = folded && n === 1 ? '' : String(n);
            step.op = inferOp(step);
            rejectMisnamedReplace(step, args, suffix, true);
            rejectMissingLineContent(step, suffix, args, true);
            return step;
        });
        if (notes.length) Object.defineProperty(steps, 'notes', { value: notes, enumerable: false });
        return steps;
    }

    const single = { step: 1, ...flatStepOf(args) };
    if (single.op === undefined && single.target === undefined && single.start === undefined && single.symbol === undefined
        && single.lines === undefined && single.after === undefined && single.before === undefined) {
        // AI 常沿用别的编辑工具的写法（oldCode/newCode、old_string/new_string）或拼错 target，点名告诉它该写什么
        const misnamedTarget = findUnconsumedPayloadKey(args, ['target'], { isTopLevel: true });
        const misnamed = Object.keys(args).filter(key => TARGET_TYPO_RE.test(key) || REPLACE_TYPO_RE.test(key.toLowerCase()));
        if (misnamedTarget || misnamed.some(key => TARGET_TYPO_RE.test(key))) {
            const names = [...new Set([misnamedTarget, ...misnamed].filter(Boolean))];
            throw new Error(`EditCode 不认识参数 ${names.join(' / ')}：按内容替换请写 target（原来的代码）和 replace（新的代码）。这次没有执行。`);
        }
        throw new Error('EditCode 缺少编辑内容。单步示例：start/end/content、target/replace 或 symbol/content；多步用 op1/start1/content1、op2/target2/replace2、symbol3/content3 …');
    }
    single.op = inferOp(single);
    rejectMisnamedReplace(single, args, '', true);
    rejectMissingLineContent(single, '', args, true);
    return [single];
}

function isFlatStepField(key) {
    return STEP_FIELDS.includes(key) && !BATCH_LEVEL_FIELDS.has(key);
}

function isNumberedStepField(key) {
    return NUMBERED_STEP_RE.test(key);
}

function hasFlatEditFields(args) {
    return STEP_FIELDS.some(field => !BATCH_LEVEL_FIELDS.has(field) && Object.hasOwn(args, field));
}

module.exports = { lowerKeys, pick, str, bool, num, json, list, requireReason, parseStrictCommit, parseOptionalReason, parseQueryIntent, isQueryCommitRequested, parseEditSteps, hasNumberedSteps, hasFlatEditFields, isFlatStepField, isNumberedStepField, findUnconsumedPayloadKey, damerauLevenshtein };