'use strict';
/**
 * ProjectForge Draft 施工胶囊诊断、差量校准与引导文案构建。
 *
 * 职责边界：
 * - 纯内存结构分析与差量合并，不做磁盘读写、不持数据库、不绕过任何写权或校验；
 * - 仅在 EditCode / CreateFile 零写入失败时分析载荷、识别可校准错误（漏参/误名/锚点失败/批处理局部错误），
 *   并在下轮携带 capsuleId 时将极简校准指令（补字段 / rename / acceptFix / fixN）合入草稿副本重新提交。
 */

const A = require('./args');

const DEFAULT_MIN_CAPTURE_CHARS = 120;
const DEFAULT_MIN_CAPTURE_LINES = 4;
const DEFAULT_MIN_ALIAS_CHARS = 40;

const META_ONLY_KEYS = new Set([
    'command', 'action', 'tool_name', 'projectid', 'project', 'id',
    'reason', 'todo', 'todoid', 'maid', 'valet', 'agent', 'operationid',
    'capsuleid', 'capsule', 'acceptfix', 'rename', 'mode', 'drift',
    'revertonsyntaxerror', 'expectedhash', 'sourcehash', 'dryrun',
    'draftedits', 'draft_edits', 'draftrevision', 'draft_revision', 'slot', 'fixes',
    'ink', 'river', 'archery', 'timely_contact', 'tool_password', 'jev',
]);

const CREATE_ALIAS_RE = /^(replacement|replace|new[_-]?(?:content|text|code|string)|text|code|body|data|source|contents?)$/i;
const EDIT_REPLACE_ALIAS_RE = /^(replacement|replace[_-]?(?:with|text|content|code|to)|new[_-]?(?:content|text|code|string|value)|updated[_-]?(?:content|text|code)|body|code|text|patch|value)(\d*)$/i;
const EDIT_TARGET_ALIAS_RE = /^(old[_-]?(?:code|string|text|content)|search|find|original|source[_-]?(?:code|text|content))(\d*)$/i;

function clonePlain(value) {
    if (value === null || value === undefined || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(clonePlain);
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = clonePlain(v);
    return out;
}

function normalizeLowerArgs(rawArgs) {
    const out = {};
    for (const [k, v] of Object.entries(rawArgs || {})) {
        const low = String(k).toLowerCase();
        out[low] = v;
    }
    return out;
}

function collectPayloadStats(command, rawArgs) {
    const lower = A.lowerKeys(rawArgs || {});
    let chars = 0;
    let maxLines = 0;
    let stepCount = 0;
    let fileCount = 0;
    let hasAliasField = false;
    let aliasChars = 0;

    const inspectText = (val, isAlias = false) => {
        if (typeof val !== 'string') return;
        chars += val.length;
        if (isAlias) {
            hasAliasField = true;
            aliasChars = Math.max(aliasChars, val.length);
        }
        const lines = val ? val.split(/\r?\n/).length : 0;
        if (lines > maxLines) maxLines = lines;
    };

    const inspectStepObj = (obj) => {
        if (!obj || typeof obj !== 'object') return;
        stepCount += 1;
        for (const [k, v] of Object.entries(obj)) {
            const low = k.toLowerCase();
            if (typeof v !== 'string') continue;
            if (['content', 'replace', 'target', 'expect'].includes(low)) {
                inspectText(v, false);
            } else if (!['op', 'symbol', 'range', 'after', 'before', 'lines', 'start', 'end', 'line', 'pick', 'drift', 'reason', 'todo', 'path', 'file', 'filepath', 'mode', 'revertonsyntaxerror', 'expectedhash', 'sourcehash'].includes(low)) {
                const isAlias = EDIT_REPLACE_ALIAS_RE.test(low)
                    || EDIT_TARGET_ALIAS_RE.test(low)
                    || A.damerauLevenshtein(low, 'replace') <= 2
                    || A.damerauLevenshtein(low, 'content') <= 2
                    || A.damerauLevenshtein(low, 'target') <= 2;
                inspectText(v, isAlias);
            }
        }
    };

    if (String(command).toLowerCase() === 'createfile') {
        fileCount = 1;
        if (typeof lower.content === 'string') inspectText(lower.content, false);
        for (const [k, v] of Object.entries(rawArgs || {})) {
            const low = k.toLowerCase();
            if (META_ONLY_KEYS.has(low) || ['path', 'file', 'filepath', 'content', 'overwrite'].includes(low)) continue;
            if (typeof v === 'string') {
                const isAlias = CREATE_ALIAS_RE.test(low) || A.damerauLevenshtein(low, 'content') <= 2;
                inspectText(v, isAlias);
            }
        }
    } else {
        if (lower.files !== undefined) {
            let parsedFiles = null;
            if (Array.isArray(lower.files)) parsedFiles = lower.files;
            else if (typeof lower.files === 'string') {
                inspectText(lower.files, false);
                try { parsedFiles = JSON.parse(lower.files); } catch { parsedFiles = null; }
            }
            if (Array.isArray(parsedFiles)) {
                fileCount = parsedFiles.length;
                for (const entry of parsedFiles) {
                    if (!entry || typeof entry !== 'object') continue;
                    if (Array.isArray(entry.edits)) {
                        for (const st of entry.edits) inspectStepObj(st);
                    } else if (typeof entry.edits === 'string') {
                        inspectText(entry.edits, false);
                        try {
                            const arr = JSON.parse(entry.edits);
                            if (Array.isArray(arr)) arr.forEach(inspectStepObj);
                        } catch { /* ignore */ }
                    } else {
                        inspectStepObj(entry);
                    }
                }
            }
        } else if (lower.edits !== undefined) {
            fileCount = 1;
            let parsedEdits = null;
            if (Array.isArray(lower.edits)) parsedEdits = lower.edits;
            else if (typeof lower.edits === 'string') {
                inspectText(lower.edits, false);
                try { parsedEdits = JSON.parse(lower.edits); } catch { parsedEdits = null; }
            }
            if (Array.isArray(parsedEdits)) parsedEdits.forEach(inspectStepObj);
        } else {
            fileCount = A.str(lower, 'path', 'file', 'filePath') ? 1 : 0;
            const numbered = new Set();
            for (const [k, v] of Object.entries(rawArgs || {})) {
                const low = k.toLowerCase();
                if (META_ONLY_KEYS.has(low) || ['path', 'file', 'filepath'].includes(low)) continue;
                const mNum = low.match(/^(?:op|start|end|lines|after|before|content|target|replace|symbol)(\d+)$/);
                if (mNum) numbered.add(mNum[1]);
                if (typeof v === 'string') {
                    const stem = low.replace(/\d+$/, '');
                    const isAlias = EDIT_REPLACE_ALIAS_RE.test(low)
                        || EDIT_TARGET_ALIAS_RE.test(low)
                        || A.damerauLevenshtein(stem, 'replace') <= 2
                        || A.damerauLevenshtein(stem, 'content') <= 2
                        || A.damerauLevenshtein(stem, 'target') <= 2;
                    inspectText(v, isAlias && !['op', 'start', 'end', 'lines', 'after', 'before', 'content', 'target', 'replace', 'symbol', 'expect', 'line', 'pick', 'range'].includes(stem));
                }
            }
            stepCount = Math.max(numbered.size, chars > 0 ? 1 : 0);
        }
    }

    return { chars, maxLines, stepCount, fileCount, hasAliasField, aliasChars };
}

function shouldCaptureDraft(command, rawArgs, { forceCapture = false } = {}) {
    const cmd = String(command || '').toLowerCase();
    if (cmd !== 'editcode' && cmd !== 'createfile') return false;
    const stats = collectPayloadStats(cmd, rawArgs);
    if (stats.chars <= 0) return false;
    if (forceCapture) return true;
    if (stats.chars >= DEFAULT_MIN_CAPTURE_CHARS) return true;
    if (stats.maxLines >= DEFAULT_MIN_CAPTURE_LINES) return true;
    if (stats.fileCount >= 2 || stats.stepCount >= 2) return true;
    if (stats.hasAliasField && stats.aliasChars >= DEFAULT_MIN_ALIAS_CHARS) return true;
    return false;
}

function formatByteSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    return `${(bytes / 1024).toFixed(1)} KiB`;
}

function summarizePayload(command, rawArgs, bytes) {
    const stats = collectPayloadStats(command, rawArgs);
    const lower = A.lowerKeys(rawArgs || {});
    const pathLabel = A.str(lower, 'path', 'file', 'filePath');
    return {
        command,
        path: pathLabel || null,
        fileCount: stats.fileCount,
        stepCount: stats.stepCount,
        chars: stats.chars,
        maxLines: stats.maxLines,
        bytes,
    };
}

function findBestTargetFieldForStep(stepObj, suffix = '', isTopLevel = false) {
    const lower = A.lowerKeys(stepObj || {});
    const hasTarget = lower[`target${suffix}`] !== undefined;
    const hasReplace = lower[`replace${suffix}`] !== undefined;
    const hasContent = lower[`content${suffix}`] !== undefined;
    const hasLineRange = lower[`start${suffix}`] !== undefined || lower[`lines${suffix}`] !== undefined;
    const hasInsert = lower[`after${suffix}`] !== undefined || lower[`before${suffix}`] !== undefined;
    const hasSymbol = lower[`symbol${suffix}`] !== undefined;

    if (hasInsert && !hasContent) {
        if (lower[`replace${suffix}`] !== undefined) {
            return { from: `replace${suffix}`, to: `content${suffix}`, kind: 'rename', confidence: 'high' };
        }
        const bad = A.findUnconsumedPayloadKey(stepObj, ['content', 'replace'], { suffix, isTopLevel });
        if (bad) return { from: bad, to: `content${suffix}`, kind: 'rename', confidence: 'high' };
    }
    if (hasLineRange && !hasSymbol && !hasContent && String(lower[`op${suffix}`] || '').toLowerCase() !== 'delete') {
        if (lower[`replace${suffix}`] !== undefined) {
            return { from: `replace${suffix}`, to: `content${suffix}`, kind: 'rename', confidence: 'high' };
        }
        const bad = A.findUnconsumedPayloadKey(stepObj, ['content'], { suffix, isTopLevel });
        if (bad) return { from: bad, to: `content${suffix}`, kind: 'rename', confidence: 'high' };
    }
    if (hasTarget && !hasReplace && !hasContent) {
        const bad = A.findUnconsumedPayloadKey(stepObj, ['replace', 'content'], { suffix, isTopLevel });
        if (bad) return { from: bad, to: `replace${suffix}`, kind: 'rename', confidence: 'high' };
    }
    if (hasSymbol && !hasTarget && !hasContent && String(lower[`op${suffix}`] || '').toLowerCase() !== 'delete') {
        const bad = A.findUnconsumedPayloadKey(stepObj, ['content', 'replace'], { suffix, isTopLevel });
        if (bad && !/^replace\d*$/i.test(bad)) {
            return { from: bad, to: `content${suffix}`, kind: 'rename', confidence: 'high' };
        }
    }
    if (!hasTarget && !hasLineRange && !hasInsert && !hasSymbol) {
        const badTarget = A.findUnconsumedPayloadKey(stepObj, ['target'], { suffix, isTopLevel });
        const badReplace = A.findUnconsumedPayloadKey(stepObj, ['replace', 'content'], { suffix, isTopLevel });
        if (badTarget) {
            return { from: badTarget, to: `target${suffix}`, kind: 'rename', confidence: 'high', extraRename: badReplace ? { from: badReplace, to: `replace${suffix}` } : null };
        }
    }
    return null;
}

function extractRejectedStepEntries(result) {
    const outcome = result?.outcome || result || {};
    const errs = Array.isArray(outcome.errors) ? outcome.errors : [];
    const seen = new Set();
    const out = [];
    for (const err of errs) {
        if (err && Number.isInteger(err.step) && err.step >= 1 && !seen.has(err.step)) {
            seen.add(err.step);
            out.push({ stepIndex: err.step - 1, reason: err.message || '' });
        }
    }
    if (out.length) return out;
    const singleStep = Number.isInteger(outcome.step) && outcome.step >= 1
        ? outcome.step - 1
        : (Number.isInteger(result?.step) && result.step >= 1 ? result.step - 1 : 0);
    return [{ stepIndex: singleStep, reason: result?.message || outcome.reason || '' }];
}

/**
 * 分析失败原因并生成结构化校准诊断列表（供自动生成最短重试指引与 fixN 映射）。
 */
function analyzeDraftDiagnostics({ command, rawArgs, error = null, result = null }) {
    const cmd = String(command || '').toLowerCase();
    const lower = A.lowerKeys(rawArgs || {});
    const diagnostics = [];
    const missingTop = [];
    const errMsg = String(error?.message || result?.message || '');

    if (!A.str(lower, 'projectId', 'project', 'id') || /工程 .* 不存在/.test(errMsg)) {
        missingTop.push('projectId');
    }
    if (!A.str(lower, 'reason')) {
        missingTop.push('reason');
    }

    if (cmd === 'createfile') {
        if (!A.str(lower, 'path', 'file', 'filePath')) {
            missingTop.push('path');
        }
        const hasContent = Object.hasOwn(lower, 'content') && lower.content !== undefined && lower.content !== null;
        if (!hasContent) {
            for (const rawKey of Object.keys(rawArgs || {})) {
                const low = rawKey.toLowerCase();
                if (META_ONLY_KEYS.has(low) || ['path', 'file', 'filepath', 'content', 'overwrite'].includes(low)) continue;
                const val = rawArgs[rawKey];
                if (typeof val === 'string' && (CREATE_ALIAS_RE.test(low) || A.damerauLevenshtein(low, 'content') <= 2 || val.length >= 24 || val.includes('\n'))) {
                    diagnostics.push({
                        index: diagnostics.length + 1,
                        kind: 'rename',
                        scope: 'top',
                        from: rawKey,
                        to: 'content',
                        confidence: 'high',
                        label: `CreateFile 正文字段 ${rawKey} 应为 content`,
                    });
                    break;
                }
            }
        }
        if (/already exists|overwrite=true/i.test(errMsg)) {
            diagnostics.push({
                index: diagnostics.length + 1,
                kind: 'flag',
                scope: 'top',
                field: 'overwrite',
                suggestedValue: true,
                confidence: 'manual',
                label: '目标文件已存在，若确认覆盖请补充 overwrite=true',
            });
        }
        if (result?.state === 'syntaxRejected' || result?.status === 'syntaxRejected') {
            diagnostics.push({
                index: diagnostics.length + 1,
                kind: 'syntax',
                scope: 'top',
                label: 'CreateFile 语法校验未通过',
            });
        }
        return { missingTop, diagnostics };
    }

    // EditCode
    if (lower.files !== undefined) {
        let filesArr = null;
        if (Array.isArray(lower.files)) filesArr = lower.files;
        else if (typeof lower.files === 'string') {
            try { filesArr = JSON.parse(lower.files); } catch { filesArr = null; }
        }
        if (!Array.isArray(filesArr)) {
            diagnostics.push({
                index: 1,
                kind: 'json',
                scope: 'top',
                field: 'files',
                label: 'files 不是有效 JSON 数组',
            });
            return { missingTop, diagnostics };
        }
        filesArr.forEach((entry, fileIdx) => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                diagnostics.push({
                    index: diagnostics.length + 1,
                    kind: 'step_edit',
                    scope: 'file',
                    fileIndex: fileIdx,
                    label: `files[${fileIdx}] 必须是对象`,
                });
                return;
            }
            const fLower = A.lowerKeys(entry);
            const filePath = A.str(fLower, 'path', 'file', 'filePath') || `files[${fileIdx}]`;
            if (!A.str(fLower, 'path', 'file', 'filePath')) {
                diagnostics.push({
                    index: diagnostics.length + 1,
                    kind: 'missing_field',
                    scope: 'file',
                    fileIndex: fileIdx,
                    field: 'path',
                    label: `files[${fileIdx}] 缺少 path`,
                });
            }
            if (fLower.edits !== undefined) {
                let editsArr = null;
                if (Array.isArray(fLower.edits)) editsArr = fLower.edits;
                else if (typeof fLower.edits === 'string') {
                    try { editsArr = JSON.parse(fLower.edits); } catch { editsArr = null; }
                }
                if (!Array.isArray(editsArr)) {
                    diagnostics.push({
                        index: diagnostics.length + 1,
                        kind: 'json',
                        scope: 'file',
                        fileIndex: fileIdx,
                        field: 'edits',
                        label: `${filePath} · edits 不是有效 JSON 数组`,
                    });
                    return;
                }
                editsArr.forEach((st, stepIdx) => {
                    const fix = findBestTargetFieldForStep(st, '', false);
                    if (fix) {
                        diagnostics.push({
                            index: diagnostics.length + 1,
                            kind: 'rename',
                            scope: 'file_edit',
                            fileIndex: fileIdx,
                            stepIndex: stepIdx,
                            filePath,
                            from: fix.from,
                            to: fix.to,
                            extraRename: fix.extraRename || null,
                            confidence: fix.confidence,
                            label: `${filePath} · 步骤${stepIdx + 1}：${fix.from} 应为 ${fix.to}`,
                        });
                    }
                });
            } else {
                const fix = findBestTargetFieldForStep(entry, '', false);
                if (fix) {
                    diagnostics.push({
                        index: diagnostics.length + 1,
                        kind: 'rename',
                        scope: 'file',
                        fileIndex: fileIdx,
                        filePath,
                        from: fix.from,
                        to: fix.to,
                        extraRename: fix.extraRename || null,
                        confidence: fix.confidence,
                        label: `${filePath}：${fix.from} 应为 ${fix.to}`,
                    });
                }
            }
        });

        // 如果静态没有发现误名错误，再检查 Rust 返回的拒绝文件与真实失败步骤定位（outcome.errors[].step）
        if (result && (result.state === 'planningRejected' || result.state === 'syntaxRejected' || result.status === 'error')) {
            const rejectedPath = result.filePath || '';
            const matchedIdx = rejectedPath
                ? filesArr.findIndex(f => {
                    const p = A.str(A.lowerKeys(f || {}), 'path', 'file', 'filePath');
                    return p === rejectedPath || p.endsWith(`/${rejectedPath}`) || rejectedPath.endsWith(`/${p}`);
                })
                : -1;
            const fileIndex = matchedIdx >= 0 ? matchedIdx : 0;
            const entry = filesArr[fileIndex] || {};
            const hasEdits = entry && (Array.isArray(entry.edits) || typeof entry.edits === 'string');
            const filePathLabel = rejectedPath || A.str(A.lowerKeys(entry), 'path', 'file', 'filePath') || `files[${fileIndex}]`;
            if (result.state === 'syntaxRejected') {
                diagnostics.push({
                    index: diagnostics.length + 1,
                    kind: 'syntax',
                    scope: hasEdits ? 'file_edit' : 'file',
                    fileIndex,
                    ...(hasEdits ? { stepIndex: 0 } : {}),
                    filePath: filePathLabel,
                    label: `${filePathLabel} 语法校验未通过`,
                });
            } else {
                for (const { stepIndex, reason } of extractRejectedStepEntries(result)) {
                    diagnostics.push({
                        index: diagnostics.length + 1,
                        kind: 'target_mismatch',
                        scope: hasEdits ? 'file_edit' : 'file',
                        fileIndex,
                        ...(hasEdits ? { stepIndex } : {}),
                        filePath: filePathLabel,
                        label: `${filePathLabel} · 步骤${stepIndex + 1} 定位/预检未通过（${reason || '未匹配'}）`,
                    });
                }
            }
        }
        return { missingTop, diagnostics };
    }

    // 单文件 EditCode
    if (!A.str(lower, 'path', 'file', 'filePath')) {
        missingTop.push('path');
    }
    if (lower.edits !== undefined) {
        let editsArr = null;
        if (Array.isArray(lower.edits)) editsArr = lower.edits;
        else if (typeof lower.edits === 'string') {
            try { editsArr = JSON.parse(lower.edits); } catch { editsArr = null; }
        }
        if (!Array.isArray(editsArr)) {
            diagnostics.push({ index: 1, kind: 'json', scope: 'top', field: 'edits', label: 'edits 不是有效 JSON 数组' });
        } else {
            editsArr.forEach((st, stepIdx) => {
                const fix = findBestTargetFieldForStep(st, '', false);
                if (fix) {
                    diagnostics.push({
                        index: diagnostics.length + 1,
                        kind: 'rename',
                        scope: 'edit',
                        stepIndex: stepIdx,
                        from: fix.from,
                        to: fix.to,
                        extraRename: fix.extraRename || null,
                        confidence: fix.confidence,
                        label: `步骤${stepIdx + 1}：${fix.from} 应为 ${fix.to}`,
                    });
                }
            });
        }
    } else if (A.hasNumberedSteps(lower)) {
        const nums = new Set();
        for (const k of Object.keys(lower)) {
            const m = k.match(/(\d+)$/);
            if (m) nums.add(m[1]);
        }
        for (const suffix of [...nums].sort((a, b) => Number(a) - Number(b))) {
            const fix = findBestTargetFieldForStep(rawArgs, suffix, true);
            if (fix) {
                diagnostics.push({
                    index: diagnostics.length + 1,
                    kind: 'rename',
                    scope: 'top',
                    from: fix.from,
                    to: fix.to,
                    extraRename: fix.extraRename || null,
                    confidence: fix.confidence,
                    label: `步骤${suffix}：${fix.from} 应为 ${fix.to}`,
                });
            }
        }
    } else {
        const fix = findBestTargetFieldForStep(rawArgs, '', true);
        if (fix) {
            diagnostics.push({
                index: diagnostics.length + 1,
                kind: 'rename',
                scope: 'top',
                from: fix.from,
                to: fix.to,
                extraRename: fix.extraRename || null,
                confidence: fix.confidence,
                label: `${fix.from} 应为 ${fix.to}`,
            });
        }
    }

    if (!diagnostics.length && result && (result.state === 'planningRejected' || result.state === 'syntaxRejected')) {
        const hasEdits = lower.edits !== undefined;
        const hasNumbered = !hasEdits && A.hasNumberedSteps(lower);
        if (result.state === 'syntaxRejected') {
            diagnostics.push({
                index: 1,
                kind: 'syntax',
                scope: hasEdits ? 'edit' : 'top',
                ...(hasEdits ? { stepIndex: 0 } : {}),
                label: '语法校验未通过',
            });
        } else {
            for (const { stepIndex, reason } of extractRejectedStepEntries(result)) {
                diagnostics.push({
                    index: diagnostics.length + 1,
                    kind: 'target_mismatch',
                    scope: hasEdits ? 'edit' : 'top',
                    ...(hasEdits ? { stepIndex } : {}),
                    ...(hasNumbered ? { to: `target${stepIndex + 1}` } : {}),
                    label: `步骤${stepIndex + 1} 定位/预检未通过${reason ? `（${reason}）` : ''}`,
                });
            }
        }
    }

    return { missingTop, diagnostics };
}

function renameFieldInObject(obj, fromKey, toKey) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    const fromLow = String(fromKey).toLowerCase();
    const toLow = String(toKey).toLowerCase();
    let matchedKey = null;
    for (const k of Object.keys(obj)) {
        if (k.toLowerCase() === fromLow) {
            matchedKey = k;
            break;
        }
    }
    if (!matchedKey) return false;
    for (const k of Object.keys(obj)) {
        if (k.toLowerCase() === toLow && obj[k] !== undefined && obj[k] !== null && obj[k] !== '') {
            throw new Error(`[ProjectForge] 无法将 ${fromKey} 改名为 ${toKey}：目标字段 ${k} 已存在且非空。`);
        }
    }
    const val = obj[matchedKey];
    delete obj[matchedKey];
    for (const k of Object.keys(obj)) {
        if (k.toLowerCase() === toLow) delete obj[k];
    }
    obj[toKey] = val;
    return true;
}

function parseRenamePairs(rawRename) {
    if (!rawRename) return [];
    const items = Array.isArray(rawRename)
        ? rawRename
        : String(rawRename).split(/[\r\n,;]+/).map(s => s.trim()).filter(Boolean);
    const pairs = [];
    for (const item of items) {
        const m = String(item).match(/^([^:=->]+?)\s*(?::|->|=)\s*([^:=->]+)$/);
        if (!m) {
            throw new Error(`[ProjectForge] rename 格式无效：“${item}”，请使用 oldKey:newKey 或 oldKey->newKey。`);
        }
        pairs.push({ from: m[1].trim(), to: m[2].trim() });
    }
    return pairs;
}

function applyStepFixValue(targetObj, fixVal, diag) {
    if (!targetObj || typeof targetObj !== 'object') return;
    let parsedObj = null;
    if (fixVal && typeof fixVal === 'object' && !Array.isArray(fixVal)) {
        parsedObj = fixVal;
    } else if (typeof fixVal === 'string' && fixVal.trim().startsWith('{')) {
        try {
            const candidate = JSON.parse(fixVal);
            if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) parsedObj = candidate;
        } catch { /* treat as plain string target/content */ }
    }
    if (parsedObj) {
        for (const [k, v] of Object.entries(parsedObj)) {
            const low = k.toLowerCase();
            for (const oldK of Object.keys(targetObj)) {
                if (oldK.toLowerCase() === low) delete targetObj[oldK];
            }
            targetObj[k] = v;
        }
        return;
    }
    if (diag?.kind === 'missing_field' && diag.field) {
        for (const oldK of Object.keys(targetObj)) {
            if (oldK.toLowerCase() === diag.field.toLowerCase()) delete targetObj[oldK];
        }
        targetObj[diag.field] = fixVal;
        return;
    }
    // 默认：针对 target_mismatch / missing target 覆盖 target；若是缺 content/replace 改写对应字段
    const fieldName = diag?.to || 'target';
    for (const oldK of Object.keys(targetObj)) {
        if (oldK.toLowerCase() === fieldName.toLowerCase()) delete targetObj[oldK];
    }
    targetObj[fieldName] = fixVal;
}

function resolveContainerStep(mergedArgs, diag) {
    const lower = normalizeLowerArgs(mergedArgs);
    if (diag.scope === 'top') return mergedArgs;
    if (diag.scope === 'edit') {
        if (typeof lower.edits === 'string') {
            try { mergedArgs.edits = JSON.parse(lower.edits); } catch { return null; }
            for (const k of Object.keys(mergedArgs)) {
                if (k !== 'edits' && k.toLowerCase() === 'edits') delete mergedArgs[k];
            }
        }
        return Array.isArray(mergedArgs.edits) ? mergedArgs.edits[diag.stepIndex] : null;
    }
    if (diag.scope === 'file' || diag.scope === 'file_edit') {
        let filesKey = Object.keys(mergedArgs).find(k => k.toLowerCase() === 'files') || 'files';
        if (typeof mergedArgs[filesKey] === 'string') {
            try { mergedArgs[filesKey] = JSON.parse(mergedArgs[filesKey]); } catch { return null; }
        }
        const filesArr = mergedArgs[filesKey];
        if (!Array.isArray(filesArr)) return null;
        const fileEntry = filesArr[diag.fileIndex];
        if (!fileEntry || typeof fileEntry !== 'object') return null;
        if (diag.scope === 'file') return fileEntry;
        const editsKey = Object.keys(fileEntry).find(k => k.toLowerCase() === 'edits') || 'edits';
        if (typeof fileEntry[editsKey] === 'string') {
            try { fileEntry[editsKey] = JSON.parse(fileEntry[editsKey]); } catch { return null; }
        }
        return Array.isArray(fileEntry[editsKey]) ? fileEntry[editsKey][diag.stepIndex] : null;
    }
    return null;
}

/**
 * 将本轮差量校准参数合并到 Draft 原始参数副本中，返回新的 rawArgs（纯函数，不修改输入对象）。
 */
function applyDraftCalibration(draft, incomingRawArgs) {
    const merged = clonePlain(draft.rawArgs || {});
    const incoming = incomingRawArgs && typeof incomingRawArgs === 'object' ? incomingRawArgs : {};
    const lowerIn = A.lowerKeys(incoming);

    const diagnostics = Array.isArray(draft.diagnostics) ? draft.diagnostics : [];
    const acceptFix = lowerIn.acceptfix !== undefined ? A.bool(lowerIn.acceptfix, false) : false;

    // 1. acceptFix=true：应用所有高置信度自动重命名
    if (acceptFix) {
        const autoItems = diagnostics.filter(d => d.kind === 'rename' && d.confidence === 'high');
        if (!autoItems.length) {
            throw new Error(`[ProjectForge] 草稿 ${draft.id} 没有可自动应用的字段改名方案（acceptFix）。请直接补充缺失或修正后的参数。`);
        }
        for (const diag of autoItems) {
            const targetObj = resolveContainerStep(merged, diag);
            if (targetObj) {
                renameFieldInObject(targetObj, diag.from, diag.to);
                if (diag.extraRename) renameFieldInObject(targetObj, diag.extraRename.from, diag.extraRename.to);
            }
        }
    }

    // 2. rename="old:new"：顶层或对应诊断上下文改名
    if (lowerIn.rename !== undefined && String(lowerIn.rename).trim() !== '') {
        const pairs = parseRenamePairs(lowerIn.rename);
        for (const { from, to } of pairs) {
            let applied = renameFieldInObject(merged, from, to);
            if (!applied) {
                for (const diag of diagnostics) {
                    const targetObj = resolveContainerStep(merged, diag);
                    if (targetObj && renameFieldInObject(targetObj, from, to)) {
                        applied = true;
                        break;
                    }
                }
            }
            if (!applied) {
                throw new Error(`[ProjectForge] 草稿 ${draft.id} 中未找到待改名字段 “${from}”。`);
            }
        }
    }

    // 3. fix1, fix2, ... 精确映射到 diagnostics[#N]
    for (const [key, val] of Object.entries(incoming)) {
        const m = key.toLowerCase().match(/^fix(\d+)$/);
        if (!m) continue;
        const idx = Number(m[1]);
        const diag = diagnostics.find(d => d.index === idx) || diagnostics[idx - 1];
        if (!diag) {
            throw new Error(`[ProjectForge] 草稿 ${draft.id} 不存在校准项 #${idx}（当前共有 ${diagnostics.length} 项）。`);
        }
        const targetObj = resolveContainerStep(merged, diag);
        if (!targetObj) {
            throw new Error(`[ProjectForge] 无法定位草稿 ${draft.id} 的校准项 #${idx}（${diag.label}）。`);
        }
        if (typeof val === 'string' && val.trim().toLowerCase() === 'accept') {
            if (diag.kind === 'rename') {
                renameFieldInObject(targetObj, diag.from, diag.to);
                if (diag.extraRename) renameFieldInObject(targetObj, diag.extraRename.from, diag.extraRename.to);
            } else if (diag.kind === 'flag' && diag.field) {
                targetObj[diag.field] = diag.suggestedValue;
            } else {
                throw new Error(`[ProjectForge] 校准项 #${idx}（${diag.label}）不是可自动接受的改名/标志项，请直接传入修正值。`);
            }
        } else {
            applyStepFixValue(targetObj, val, diag);
        }
    }

    // 3b. 结构化 fixes=[{ index, accept?, value?, target?, replace?, content?, path?, ... }]（严守 Strict Schema 免动态键名）
    if (lowerIn.fixes !== undefined && lowerIn.fixes !== null && lowerIn.fixes !== '') {
        const fixesList = typeof lowerIn.fixes === 'string' ? A.json(lowerIn.fixes, 'fixes') : lowerIn.fixes;
        if (!Array.isArray(fixesList) || !fixesList.length) {
            throw new Error('[ProjectForge] fixes 必须是非空数组（如 [{"index":1,"target":"..."}]）。');
        }
        const PATCH_FIELDS = ['op', 'target', 'replace', 'content', 'path', 'symbol', 'range', 'start', 'end', 'lines', 'after', 'before', 'expect', 'line', 'pick', 'drift'];
        fixesList.forEach((rawItem, itemPos) => {
            if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
                throw new Error(`[ProjectForge] fixes[${itemPos}] 必须是对象。`);
            }
            const itemLow = A.lowerKeys(rawItem);
            const idx = Number(itemLow.index);
            if (!Number.isInteger(idx) || idx < 1) {
                throw new Error(`[ProjectForge] fixes[${itemPos}].index 必须是正整数。`);
            }
            const diag = diagnostics.find(d => d.index === idx) || diagnostics[idx - 1];
            if (!diag) {
                throw new Error(`[ProjectForge] 草稿 ${draft.id} 不存在校准项 #${idx}（当前共有 ${diagnostics.length} 项）。`);
            }
            const targetObj = resolveContainerStep(merged, diag);
            if (!targetObj) {
                throw new Error(`[ProjectForge] 无法定位草稿 ${draft.id} 的校准项 #${idx}（${diag.label}）。`);
            }
            const wantsAccept = (itemLow.accept !== undefined && A.bool(itemLow.accept, false))
                || (typeof itemLow.value === 'string' && itemLow.value.trim().toLowerCase() === 'accept');
            if (wantsAccept) {
                if (diag.kind === 'rename') {
                    renameFieldInObject(targetObj, diag.from, diag.to);
                    if (diag.extraRename) renameFieldInObject(targetObj, diag.extraRename.from, diag.extraRename.to);
                } else if (diag.kind === 'flag' && diag.field) {
                    targetObj[diag.field] = diag.suggestedValue;
                } else {
                    throw new Error(`[ProjectForge] 校准项 #${idx}（${diag.label}）不是可自动接受的改名/标志项，请直接传入修正值。`);
                }
                return;
            }
            const patchObj = {};
            let hasPatchField = false;
            for (const field of PATCH_FIELDS) {
                if (itemLow[field] !== undefined) {
                    patchObj[field] = itemLow[field];
                    hasPatchField = true;
                }
            }
            if (hasPatchField) {
                applyStepFixValue(targetObj, patchObj, diag);
                return;
            }
            if (itemLow.value !== undefined) {
                applyStepFixValue(targetObj, itemLow.value, diag);
                return;
            }
            throw new Error(`[ProjectForge] fixes[${itemPos}] (index=${idx}) 缺少修正内容，请提供 target/replace/content/path/value 或 accept=true。`);
        });
    }

    // 4. 其余正常校准参数浅覆盖到顶层（删除同小写旧键，确保 A.lowerKeys 命中新值）
    const CONTROL_KEYS = new Set([
        'command', 'action', 'capsuleid', 'capsule', 'acceptfix', 'rename', 'operationid',
        'draftedits', 'draft_edits', 'draftrevision', 'draft_revision', 'slot', 'fixes',
    ]);
    for (const [key, val] of Object.entries(incoming)) {
        const low = key.toLowerCase();
        if (CONTROL_KEYS.has(low) || /^fix\d+$/i.test(low)) continue;
        if (val === undefined) continue;
        for (const existingKey of Object.keys(merged)) {
            if (existingKey.toLowerCase() === low) delete merged[existingKey];
        }
        merged[key] = val;
    }

    return merged;
}

/**
 * 渲染可读的 Draft 胶囊暂存与最短下一步指令提示。
 */
function formatDraftHint(draftResult, analysis = {}, incomingLower = {}, extra = {}) {
    if (!draftResult) return '';
    const cmd = draftResult.command || 'EditCode';
    const sum = draftResult.payloadSummary || {};
    const statsParts = [];
    if (sum.path) statsParts.push(sum.path);
    if (sum.fileCount > 1) statsParts.push(`${sum.fileCount} 个文件`);
    if (sum.stepCount > 0 && sum.fileCount <= 1) statsParts.push(`${sum.stepCount} 步`);
    if (sum.maxLines > 0) statsParts.push(`${sum.maxLines} 行`);
    statsParts.push(formatByteSize(draftResult.bytes || 0));
    const revPart = draftResult.revision ? ` · revision ${draftResult.revision}` : '';

    const lines = [
        `📦 已自动暂存施工草稿胶囊 \`${draftResult.capsuleId}\`${revPart}（保留：${statsParts.join(' / ')}，15 分钟内有效）`,
    ];
    const slots = Array.isArray(extra.slots) ? extra.slots : [];
    if (slots.length > 1) {
        lines.push(`正文槽位：${slots.map(s => `\`@${s.slot}\` ${s.label}`).join('；')}（可用 ReadCode(capsuleId="${draftResult.capsuleId}") 按需查阅）`);
    }

    const diagnostics = Array.isArray(analysis.diagnostics) ? analysis.diagnostics : [];
    const missingTop = Array.isArray(analysis.missingTop) ? analysis.missingTop : [];
    const allAutoRename = diagnostics.length > 0 && diagnostics.every(d => d.kind === 'rename' && d.confidence === 'high');

    if (diagnostics.length > 0) {
        lines.push('待校准：');
        for (const d of diagnostics.slice(0, 8)) {
            lines.push(`- #${d.index} ${d.label}`);
        }
    }

    // 生成最短可照抄重试参数提示
    const nextParams = [];
    const effectiveProjectId = draftResult.projectId || A.str(incomingLower, 'projectId', 'project', 'id');
    nextParams.push(effectiveProjectId ? `projectId="${effectiveProjectId}"` : 'projectId="..."');
    nextParams.push(`capsuleId="${draftResult.capsuleId}"`);
    if (missingTop.includes('path')) nextParams.push('path="..."');

    if (allAutoRename) {
        nextParams.push('acceptFix=true');
    } else {
        const mcpFixes = [];
        for (const d of diagnostics.slice(0, 4)) {
            if (d.kind === 'rename') {
                if (diagnostics.length === 1 && d.scope === 'top') nextParams.push(`rename="${d.from}:${d.to}"`);
                else if (extra.mcp) mcpFixes.push({ index: d.index, accept: true });
                else nextParams.push(`fix${d.index}="accept"`);
            } else if (d.kind === 'flag' && d.field) {
                nextParams.push(`${d.field}=${JSON.stringify(d.suggestedValue)}`);
            } else if (d.kind === 'target_mismatch') {
                if (diagnostics.length === 1 && d.scope === 'top' && (!d.to || d.to === 'target')) nextParams.push('target="..."');
                else if (extra.mcp) mcpFixes.push({ index: d.index, target: '正确的target' });
                else nextParams.push(`fix${d.index}="正确的target"`);
            } else if (d.kind === 'missing_field' && d.field) {
                if (extra.mcp) mcpFixes.push({ index: d.index, [d.field]: '...' });
                else nextParams.push(`fix${d.index}="..."`);
            }
        }
        if (mcpFixes.length) nextParams.push(`fixes=${JSON.stringify(mcpFixes)}`);
    }
    const effectiveReason = A.str(incomingLower, 'reason');
    nextParams.push(effectiveReason ? `reason="${effectiveReason}"` : 'reason="..."');

    if (!extra.suppressDefaultCommand) {
        lines.push(`无需重写代码正文，下一次只需调用：${cmd}(${nextParams.join(', ')})`);
    }
    if (extra.feedbackText) {
        lines.push('', extra.feedbackText);
    }
    return lines.join('\n');
}

module.exports = {
    shouldCaptureDraft,
    collectPayloadStats,
    summarizePayload,
    analyzeDraftDiagnostics,
    applyDraftCalibration,
    formatDraftHint,
};
