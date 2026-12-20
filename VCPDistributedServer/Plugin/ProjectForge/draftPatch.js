'use strict';
/**
 * ProjectForge Draft 草稿胶囊正文局部修补、按需查阅与语法 Source Map 内核（P1）。
 *
 * 职责边界：
 * - 稳定 @slot 正文索引：从 Draft 原始载荷提取所有可编辑正文（支持 CreateFile、单文件/多步/跨文件 EditCode 以及损坏的 edits/files 原始 JSON 字符串）；
 * - 原子内存修补（draftEdits）：纯内存同快照多步定位、冲突校验与原子应用，不触碰磁盘与施工账本；
 * - 按需查阅（ReadCode capsuleId）：支持总览、按 slot/lines 切片、find 关键词搜索；
 * - 语法错误 Source Map：将候选文件语法报错行号反向映射回对应 @slot 与草稿局部行号，无法可靠映射时诚实降级。
 */

const P = '[ProjectForge]';
const DEFAULT_DRIFT = 20;
const LINE_PREFIX_RE = /^\s*\d+\s*\|\s?/;
const BODY_KEY_PRIORITY = [
    'replace', 'content', 'new_content', 'replacement', 'new_code', 'new_text',
    'newcontent', 'newcode', 'newtext', 'replcae', 'contnet', 'body', 'code', 'text', 'patch', 'value',
];

function clonePlain(value) {
    if (value === null || value === undefined || typeof value !== 'object') return value;
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return Array.isArray(value) ? value.slice() : { ...value };
    }
}

function detectEol(text) {
    const s = String(text ?? '');
    const crlf = (s.match(/\r\n/g) || []).length;
    const lf = (s.match(/(?<!\r)\n/g) || []).length;
    return crlf > lf ? '\r\n' : '\n';
}

function splitLinesRaw(text) {
    const s = String(text ?? '');
    if (!s) return [];
    return s.replace(/\r\n/g, '\n').split('\n');
}

function stripLinePrefix(text) {
    const lines = splitLinesRaw(text);
    if (!lines.length) return String(text ?? '');
    const prefixed = lines.filter(l => LINE_PREFIX_RE.test(l)).length;
    if (prefixed > 0 && prefixed >= Math.ceil(lines.length * 0.6)) {
        return lines.map(l => l.replace(LINE_PREFIX_RE, '')).join('\n');
    }
    return String(text ?? '').replace(/\r\n/g, '\n');
}

function formatByteSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

function parseJsonErrorPos(rawText, err) {
    const msg = String(err?.message || err || '');
    const posMatch = msg.match(/position\s+(\d+)/i);
    if (posMatch) {
        const offset = Number(posMatch[1]);
        if (Number.isFinite(offset) && offset >= 0) {
            const prefix = String(rawText || '').slice(0, offset);
            const lines = prefix.replace(/\r\n/g, '\n').split('\n');
            return { line: lines.length, column: (lines[lines.length - 1] || '').length + 1, message: msg };
        }
    }
    const lcMatch = msg.match(/line\s+(\d+)\s+column\s+(\d+)/i);
    if (lcMatch) {
        return { line: Number(lcMatch[1]), column: Number(lcMatch[2]), message: msg };
    }
    return { line: null, column: null, message: msg };
}

function findKeyCaseInsensitive(obj, targetLower) {
    if (!obj || typeof obj !== 'object') return null;
    for (const key of Object.keys(obj)) {
        if (key.toLowerCase() === targetLower) return key;
    }
    return null;
}

function pickBodyKeyInObject(obj, excludeKeys = new Set()) {
    if (!obj || typeof obj !== 'object') return null;
    for (const candidate of BODY_KEY_PRIORITY) {
        const key = findKeyCaseInsensitive(obj, candidate);
        if (key && !excludeKeys.has(key.toLowerCase()) && typeof obj[key] === 'string') {
            return key;
        }
    }
    // 兜底：若对象中有未识别的较长字符串字段，取最长者
    let bestKey = null;
    let bestLen = 0;
    for (const [key, val] of Object.entries(obj)) {
        const low = key.toLowerCase();
        if (excludeKeys.has(low) || typeof val !== 'string') continue;
        if (['path', 'file', 'filepath', 'target', 'old_text', 'old_code', 'reason', 'maid', 'valet', 'command', 'projectid', 'project', 'id', 'symbol', 'op', 'mode', 'expect', 'lines', 'todo', 'range', 'pick'].includes(low)) {
            continue;
        }
        if (val.length > bestLen) {
            bestKey = key;
            bestLen = val.length;
        }
    }
    return bestKey;
}

function parseNumberedStepIndices(obj) {
    const indices = new Set();
    for (const key of Object.keys(obj || {})) {
        const m = key.match(/^(?:replace|content|target|op|start|end|lines|after|before|symbol|expect|new_content|replacement|body|code|text)(\d+)$/i);
        if (m) indices.add(Number(m[1]));
    }
    return [...indices].filter(Number.isFinite).sort((a, b) => a - b);
}

function pickNumberedBodyKey(obj, n) {
    for (const candidate of BODY_KEY_PRIORITY) {
        const key = findKeyCaseInsensitive(obj, `${candidate}${n}`);
        if (key && typeof obj[key] === 'string') return key;
    }
    return null;
}

function makeSlotEntry({ slot, kind = 'text', filePath = null, fileIndex = null, stepIndex = null, field, text, containerType, parseError = null, numberedIndex = null }) {
    const str = String(text ?? '');
    const lineCount = str ? splitLinesRaw(str).length : 0;
    const bytes = Buffer.byteLength(str, 'utf8');
    const parts = [];
    if (kind === 'raw_json') {
        parts.push(`原始 ${field} JSON`);
    } else {
        if (filePath) parts.push(filePath);
        if (stepIndex !== null && stepIndex !== undefined) parts.push(`步骤${stepIndex + 1}`);
        parts.push(field);
    }
    parts.push(`${lineCount}行`);
    return {
        slot,
        kind,
        filePath,
        fileIndex,
        stepIndex,
        numberedIndex,
        field,
        containerType,
        text: str,
        lineCount,
        bytes,
        parseError,
        label: parts.join(' · '),
    };
}

/**
 * 从 Draft 胶囊的 rawArgs 中提取稳定编号的 @slot 正文列表。
 */
function extractDraftSlots(command, rawArgs) {
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    const cmd = String(command || '').toLowerCase();
    const slots = [];
    let nextSlot = 1;

    if (cmd === 'createfile') {
        const pathKey = findKeyCaseInsensitive(args, 'path') || findKeyCaseInsensitive(args, 'file') || findKeyCaseInsensitive(args, 'filepath');
        const filePath = pathKey ? String(args[pathKey] || '') : null;
        const bodyKey = pickBodyKeyInObject(args);
        if (bodyKey && typeof args[bodyKey] === 'string') {
            slots.push(makeSlotEntry({
                slot: nextSlot++,
                filePath,
                stepIndex: 0,
                field: bodyKey,
                text: args[bodyKey],
                containerType: 'top',
            }));
        }
        return slots;
    }

    // EditCode: 优先检查 files
    const filesKey = findKeyCaseInsensitive(args, 'files');
    if (filesKey && args[filesKey] !== undefined) {
        let filesVal = args[filesKey];
        if (typeof filesVal === 'string') {
            try {
                filesVal = JSON.parse(filesVal);
            } catch (err) {
                slots.push(makeSlotEntry({
                    slot: nextSlot++,
                    kind: 'raw_json',
                    field: filesKey,
                    text: args[filesKey],
                    containerType: 'raw_json_top',
                    parseError: parseJsonErrorPos(args[filesKey], err),
                }));
                return slots;
            }
        }
        if (Array.isArray(filesVal)) {
            filesVal.forEach((fileItem, fIdx) => {
                if (!fileItem || typeof fileItem !== 'object') return;
                const pKey = findKeyCaseInsensitive(fileItem, 'path') || findKeyCaseInsensitive(fileItem, 'file') || findKeyCaseInsensitive(fileItem, 'filepath');
                const filePath = pKey ? String(fileItem[pKey] || '') : `files[${fIdx}]`;
                const editsKey = findKeyCaseInsensitive(fileItem, 'edits') || findKeyCaseInsensitive(fileItem, 'steps');
                if (editsKey && fileItem[editsKey] !== undefined) {
                    let stepsVal = fileItem[editsKey];
                    if (typeof stepsVal === 'string') {
                        try {
                            stepsVal = JSON.parse(stepsVal);
                        } catch (err) {
                            slots.push(makeSlotEntry({
                                slot: nextSlot++,
                                kind: 'raw_json',
                                filePath,
                                fileIndex: fIdx,
                                field: editsKey,
                                text: fileItem[editsKey],
                                containerType: 'raw_json_file_edits',
                                parseError: parseJsonErrorPos(fileItem[editsKey], err),
                            }));
                            return;
                        }
                    }
                    if (Array.isArray(stepsVal)) {
                        stepsVal.forEach((step, sIdx) => {
                            if (!step || typeof step !== 'object') return;
                            const bodyKey = pickBodyKeyInObject(step);
                            if (bodyKey && typeof step[bodyKey] === 'string') {
                                slots.push(makeSlotEntry({
                                    slot: nextSlot++,
                                    filePath,
                                    fileIndex: fIdx,
                                    stepIndex: sIdx,
                                    field: bodyKey,
                                    text: step[bodyKey],
                                    containerType: 'files_edits',
                                }));
                            }
                        });
                        return;
                    }
                }
                const bodyKey = pickBodyKeyInObject(fileItem);
                if (bodyKey && typeof fileItem[bodyKey] === 'string') {
                    slots.push(makeSlotEntry({
                        slot: nextSlot++,
                        filePath,
                        fileIndex: fIdx,
                        stepIndex: 0,
                        field: bodyKey,
                        text: fileItem[bodyKey],
                        containerType: 'files_flat',
                    }));
                }
            });
            return slots;
        }
    }

    const topPathKey = findKeyCaseInsensitive(args, 'path') || findKeyCaseInsensitive(args, 'file') || findKeyCaseInsensitive(args, 'filepath');
    const topFilePath = topPathKey ? String(args[topPathKey] || '') : null;

    // EditCode: 同文件 edits / steps
    const editsKey = findKeyCaseInsensitive(args, 'edits') || findKeyCaseInsensitive(args, 'steps');
    if (editsKey && args[editsKey] !== undefined) {
        let stepsVal = args[editsKey];
        if (typeof stepsVal === 'string') {
            try {
                stepsVal = JSON.parse(stepsVal);
            } catch (err) {
                slots.push(makeSlotEntry({
                    slot: nextSlot++,
                    kind: 'raw_json',
                    filePath: topFilePath,
                    field: editsKey,
                    text: args[editsKey],
                    containerType: 'raw_json_top',
                    parseError: parseJsonErrorPos(args[editsKey], err),
                }));
                return slots;
            }
        }
        if (Array.isArray(stepsVal)) {
            stepsVal.forEach((step, sIdx) => {
                if (!step || typeof step !== 'object') return;
                const bodyKey = pickBodyKeyInObject(step);
                if (bodyKey && typeof step[bodyKey] === 'string') {
                    slots.push(makeSlotEntry({
                        slot: nextSlot++,
                        filePath: topFilePath,
                        stepIndex: sIdx,
                        field: bodyKey,
                        text: step[bodyKey],
                        containerType: 'top_edits',
                    }));
                }
            });
            return slots;
        }
    }

    // EditCode: 编号后缀 replace1/content1
    const numbered = parseNumberedStepIndices(args);
    if (numbered.length) {
        numbered.forEach((n, idx) => {
            const bodyKey = pickNumberedBodyKey(args, n);
            if (bodyKey && typeof args[bodyKey] === 'string') {
                slots.push(makeSlotEntry({
                    slot: nextSlot++,
                    filePath: topFilePath,
                    stepIndex: idx,
                    numberedIndex: n,
                    field: bodyKey,
                    text: args[bodyKey],
                    containerType: 'top_numbered',
                }));
            }
        });
        if (slots.length) return slots;
    }

    // EditCode: 单文件单步平铺
    const bodyKey = pickBodyKeyInObject(args);
    if (bodyKey && typeof args[bodyKey] === 'string') {
        slots.push(makeSlotEntry({
            slot: nextSlot++,
            filePath: topFilePath,
            stepIndex: 0,
            field: bodyKey,
            text: args[bodyKey],
            containerType: 'top',
        }));
    }
    return slots;
}

function writeSlotText(nextArgs, slotInfo, newText) {
    if (slotInfo.containerType === 'top' || slotInfo.containerType === 'top_numbered' || slotInfo.containerType === 'raw_json_top') {
        nextArgs[slotInfo.field] = newText;
        return;
    }
    if (slotInfo.containerType === 'top_edits') {
        const editsKey = findKeyCaseInsensitive(nextArgs, 'edits') || findKeyCaseInsensitive(nextArgs, 'steps');
        if (!editsKey) return;
        let arr = nextArgs[editsKey];
        if (typeof arr === 'string') arr = JSON.parse(arr);
        if (Array.isArray(arr) && arr[slotInfo.stepIndex]) {
            arr[slotInfo.stepIndex][slotInfo.field] = newText;
            nextArgs[editsKey] = arr;
        }
        return;
    }
    const filesKey = findKeyCaseInsensitive(nextArgs, 'files');
    if (!filesKey) return;
    let filesArr = nextArgs[filesKey];
    if (typeof filesArr === 'string') filesArr = JSON.parse(filesArr);
    if (!Array.isArray(filesArr) || !filesArr[slotInfo.fileIndex]) return;
    const fileItem = filesArr[slotInfo.fileIndex];
    if (slotInfo.containerType === 'files_flat' || slotInfo.containerType === 'raw_json_file_edits') {
        fileItem[slotInfo.field] = newText;
        nextArgs[filesKey] = filesArr;
        return;
    }
    if (slotInfo.containerType === 'files_edits') {
        const editsKey = findKeyCaseInsensitive(fileItem, 'edits') || findKeyCaseInsensitive(fileItem, 'steps');
        if (!editsKey) return;
        let stepsArr = fileItem[editsKey];
        if (typeof stepsArr === 'string') stepsArr = JSON.parse(stepsArr);
        if (Array.isArray(stepsArr) && stepsArr[slotInfo.stepIndex]) {
            stepsArr[slotInfo.stepIndex][slotInfo.field] = newText;
            fileItem[editsKey] = stepsArr;
            nextArgs[filesKey] = filesArr;
        }
    }
}

// --- 纯内存文本编辑内核（基于同快照定位与原子应用） ---

function parseLineBounds(step) {
    if (step.lines !== undefined && step.lines !== null && String(step.lines).trim() !== '') {
        const raw = String(step.lines).trim();
        const m = raw.match(/^(\d+)(?:\s*-\s*(\d+))?$/);
        if (!m) throw new Error(`${P} draftEdits 的 lines="${raw}" 格式无效，请使用 "N" 或 "M-N"。`);
        const start = Number(m[1]);
        const end = m[2] ? Number(m[2]) : start;
        if (start < 1 || end < start) throw new Error(`${P} draftEdits 行范围 ${start}-${end} 无效。`);
        return { start, end };
    }
    if (step.start !== undefined || step.end !== undefined) {
        const start = Number(step.start);
        const end = step.end !== undefined ? Number(step.end) : start;
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
            throw new Error(`${P} draftEdits 行范围 start=${step.start}, end=${step.end} 无效。`);
        }
        return { start, end };
    }
    return null;
}

function linesEqualTrimmed(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
        if (a[i].trim() !== b[i].trim()) return false;
    }
    return true;
}

function findTargetMatchesInLines(lines, rawTarget) {
    const cleaned = stripLinePrefix(rawTarget);
    const targetLines = cleaned.split('\n');
    if (!targetLines.length || (targetLines.length === 1 && !targetLines[0])) return [];
    // 支持首尾 ... 锚定
    const ellipsisIdx = targetLines.findIndex(l => l.trim() === '...');
    if (ellipsisIdx > 0 && ellipsisIdx < targetLines.length - 1) {
        const head = targetLines.slice(0, ellipsisIdx);
        const tail = targetLines.slice(ellipsisIdx + 1);
        const hits = [];
        for (let i = 0; i <= lines.length - head.length; i += 1) {
            if (!linesEqualTrimmed(lines.slice(i, i + head.length), head)) continue;
            for (let j = i + head.length; j <= lines.length - tail.length; j += 1) {
                if (linesEqualTrimmed(lines.slice(j, j + tail.length), tail)) {
                    hits.push({ startIdx: i, endIdx: j + tail.length });
                    break;
                }
            }
        }
        return hits;
    }
    const hits = [];
    for (let i = 0; i <= lines.length - targetLines.length; i += 1) {
        if (linesEqualTrimmed(lines.slice(i, i + targetLines.length), targetLines)) {
            hits.push({ startIdx: i, endIdx: i + targetLines.length });
        }
    }
    return hits;
}

function resolveLineRangeWithExpect(lines, start, end, expect, drift = DEFAULT_DRIFT) {
    const s0 = start - 1;
    const e0 = end; // exclusive
    if (s0 < 0 || e0 > lines.length) {
        throw new Error(`${P} draftEdits 行范围 L${start}-${end} 超出草稿总行数（共 ${lines.length} 行）。`);
    }
    if (expect === undefined || expect === null || String(expect) === '') {
        return { startIdx: s0, endIdx: e0 };
    }
    const expLines = stripLinePrefix(String(expect)).split('\n');
    if (linesEqualTrimmed(lines.slice(s0, e0), expLines)) {
        return { startIdx: s0, endIdx: e0 };
    }
    const span = expLines.length;
    const maxDrift = Math.max(0, Math.floor(Number(drift) || DEFAULT_DRIFT));
    const matches = [];
    const lo = Math.max(0, s0 - maxDrift);
    const hi = Math.min(lines.length - span, s0 + maxDrift);
    for (let i = lo; i <= hi; i += 1) {
        if (linesEqualTrimmed(lines.slice(i, i + span), expLines)) {
            matches.push({ startIdx: i, endIdx: i + span, dist: Math.abs(i - s0) });
        }
    }
    if (matches.length === 1) {
        return { startIdx: matches[0].startIdx, endIdx: matches[0].endIdx };
    }
    if (matches.length > 1) {
        matches.sort((a, b) => a.dist - b.dist);
        if (matches[0].dist < matches[1].dist) {
            return { startIdx: matches[0].startIdx, endIdx: matches[0].endIdx };
        }
        throw new Error(`${P} draftEdits 在 L${start}-${end} ±${maxDrift} 行内 expect 命中多处，请提供更精确的上下文。`);
    }
    throw new Error(`${P} draftEdits 在 L${start}-${end} 处 expect 校验失败（实际为 "${(lines[s0] || '').trim().slice(0, 80)}"）。`);
}

function applyStepsToText(originalText, steps, slotLabel = '@1') {
    const eol = detectEol(originalText);
    const hadTrailingNewline = /\r?\n$/.test(originalText);
    const lines = originalText === '' ? [] : originalText.replace(/\r\n/g, '\n').split('\n');
    const ops = [];

    for (let idx = 0; idx < steps.length; idx += 1) {
        const rawStep = steps[idx];
        if (!rawStep || typeof rawStep !== 'object') {
            throw new Error(`${P} draftEdits[${idx}] 必须是对象。`);
        }
        const opType = String(rawStep.op || '').trim().toLowerCase();
        const hasContent = Object.prototype.hasOwnProperty.call(rawStep, 'content');
        const hasReplace = Object.prototype.hasOwnProperty.call(rawStep, 'replace');
        const newTextVal = hasContent ? rawStep.content : (hasReplace ? rawStep.replace : undefined);
        const replacementLines = newTextVal === undefined || newTextVal === null
            ? []
            : (String(newTextVal) === '' ? [] : String(newTextVal).replace(/\r\n/g, '\n').split('\n'));

        if (opType === 'insert' || rawStep.after !== undefined || rawStep.before !== undefined) {
            if (newTextVal === undefined || newTextVal === null) {
                throw new Error(`${P} draftEdits[${idx}] (${slotLabel}) insert 操作需要 content 或 replace。`);
            }
            let insertAt;
            if (rawStep.after !== undefined) {
                const rawAfter = String(rawStep.after).trim().toLowerCase();
                if (rawAfter === 'end') {
                    insertAt = lines.length;
                } else {
                    const n = Number(rawAfter);
                    if (!Number.isInteger(n) || n < 0 || n > lines.length) {
                        throw new Error(`${P} draftEdits[${idx}] (${slotLabel}) after=${rawStep.after} 超出范围（0-${lines.length}）。`);
                    }
                    insertAt = n;
                }
            } else if (rawStep.before !== undefined) {
                const n = Number(rawStep.before);
                if (!Number.isInteger(n) || n < 1 || n > lines.length + 1) {
                    throw new Error(`${P} draftEdits[${idx}] (${slotLabel}) before=${rawStep.before} 超出范围（1-${lines.length + 1}）。`);
                }
                insertAt = n - 1;
            } else {
                throw new Error(`${P} draftEdits[${idx}] (${slotLabel}) insert 操作需要 after 或 before。`);
            }
            ops.push({ idx, startIdx: insertAt, endIdx: insertAt, replacementLines, isInsert: true });
            continue;
        }

        if (opType === 'delete') {
            const bounds = parseLineBounds(rawStep);
            if (bounds) {
                const resolved = resolveLineRangeWithExpect(lines, bounds.start, bounds.end, rawStep.expect, rawStep.drift);
                ops.push({ idx, startIdx: resolved.startIdx, endIdx: resolved.endIdx, replacementLines: [], isInsert: false });
                continue;
            }
            if (typeof rawStep.target === 'string' && rawStep.target.length > 0) {
                const hits = findTargetMatchesInLines(lines, rawStep.target);
                if (hits.length === 0) throw new Error(`${P} draftEdits[${idx}] (${slotLabel}) delete 未找到 target。`);
                if (hits.length > 1) throw new Error(`${P} draftEdits[${idx}] (${slotLabel}) delete 的 target 命中 ${hits.length} 处，请增加上下文。`);
                ops.push({ idx, startIdx: hits[0].startIdx, endIdx: hits[0].endIdx, replacementLines: [], isInsert: false });
                continue;
            }
            throw new Error(`${P} draftEdits[${idx}] (${slotLabel}) delete 需要 start/end/lines 或 target。`);
        }

        // 默认替换：支持 target（整行块/首尾锚定，或单行行内精确子串）或 start/end/lines
        if (typeof rawStep.target === 'string' && rawStep.target.length > 0) {
            if (newTextVal === undefined) {
                throw new Error(`${P} draftEdits[${idx}] (${slotLabel}) target 替换需要 replace 或 content（删除请显式传 op="delete" 或 replace=""）。`);
            }
            const hits = findTargetMatchesInLines(lines, rawStep.target);
            if (hits.length === 1) {
                ops.push({ idx, startIdx: hits[0].startIdx, endIdx: hits[0].endIdx, replacementLines, isInsert: false });
                continue;
            }
            if (hits.length > 1) {
                throw new Error(`${P} draftEdits[${idx}] (${slotLabel}) target 在草稿正文中命中 ${hits.length} 处，请补充更多上下文行以唯一锁定。`);
            }
            // 单行行内精确子串兜底（如 msg.contnet -> msg.content）
            const needle = stripLinePrefix(rawStep.target);
            if (!needle.includes('\n') && needle.length > 0) {
                const subHits = [];
                for (let li = 0; li < lines.length; li += 1) {
                    let pos = lines[li].indexOf(needle);
                    while (pos !== -1) {
                        subHits.push({ lineIdx: li, col: pos });
                        pos = lines[li].indexOf(needle, pos + needle.length);
                    }
                }
                if (subHits.length === 1) {
                    const hit = subHits[0];
                    const lineStr = lines[hit.lineIdx];
                    const repStr = newTextVal === null ? '' : String(newTextVal).replace(/\r\n/g, '\n');
                    const replacedLine = lineStr.slice(0, hit.col) + repStr + lineStr.slice(hit.col + needle.length);
                    ops.push({ idx, startIdx: hit.lineIdx, endIdx: hit.lineIdx + 1, replacementLines: replacedLine.split('\n'), isInsert: false });
                    continue;
                }
                if (subHits.length > 1) {
                    throw new Error(`${P} draftEdits[${idx}] (${slotLabel}) target 子串在草稿正文中命中 ${subHits.length} 处，请补充更多上下文以唯一锁定。`);
                }
            }
            throw new Error(`${P} draftEdits[${idx}] (${slotLabel}) 未在草稿正文中找到 target，请用 ReadCode(capsuleId) 核对草稿内容。`);
        }

        const bounds = parseLineBounds(rawStep);
        if (bounds) {
            if (newTextVal === undefined) {
                throw new Error(`${P} draftEdits[${idx}] (${slotLabel}) 按行替换需要 content 或 replace。`);
            }
            const resolved = resolveLineRangeWithExpect(lines, bounds.start, bounds.end, rawStep.expect, rawStep.drift);
            ops.push({ idx, startIdx: resolved.startIdx, endIdx: resolved.endIdx, replacementLines, isInsert: false });
            continue;
        }

        throw new Error(`${P} draftEdits[${idx}] (${slotLabel}) 缺少定位字段（需 target、start/end/lines 或 op="insert"+after/before）。`);
    }

    // 冲突检测：同快照下不允许重叠替换区间，也不允许两个 insert 落同一点
    const sorted = ops.slice().sort((a, b) => (a.startIdx - b.startIdx) || (a.endIdx - b.endIdx) || (a.idx - b.idx));
    for (let i = 1; i < sorted.length; i += 1) {
        const prev = sorted[i - 1];
        const curr = sorted[i];
        const samePointInsert = prev.isInsert && curr.isInsert && prev.startIdx === curr.startIdx;
        const overlaps = !prev.isInsert && curr.startIdx < prev.endIdx;
        if (samePointInsert || overlaps) {
            throw new Error(`${P} draftEdits 在 ${slotLabel} 中存在重叠或冲突区间（步骤 #${prev.idx + 1} 与 #${curr.idx + 1}），整组未应用。`);
        }
    }

    // 从后往前应用，确保原始行号不漂移
    const nextLines = lines.slice();
    for (let i = sorted.length - 1; i >= 0; i -= 1) {
        const op = sorted[i];
        nextLines.splice(op.startIdx, op.endIdx - op.startIdx, ...op.replacementLines);
    }

    let out = nextLines.join(eol);
    if (hadTrailingNewline && out.length > 0 && !out.endsWith(eol)) {
        // 若原文本有尾换行且未显式删空，保持风格
    }
    return { text: out, appliedCount: ops.length, lineCount: nextLines.length };
}

function parseDraftEditsInput(rawDraftEdits) {
    let parsed = rawDraftEdits;
    if (typeof parsed === 'string') {
        const trimmed = parsed.trim();
        if (!trimmed) return [];
        try {
            parsed = JSON.parse(trimmed);
        } catch (err) {
            throw new Error(`${P} draftEdits JSON 解析失败：${err.message}`);
        }
    }
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object') return [parsed];
    throw new Error(`${P} draftEdits 必须是编辑步骤数组（或单个步骤对象）。`);
}

/**
 * 对 Draft 胶囊正文执行多步骤原子修补（全部校验通过才返回新 rawArgs，否则抛错且不修改原对象）。
 */
function applyDraftEdits(command, rawArgs, rawDraftEdits, defaultSlot = null) {
    const steps = parseDraftEditsInput(rawDraftEdits);
    if (!steps.length) {
        throw new Error(`${P} draftEdits 不能为空。`);
    }
    const slots = extractDraftSlots(command, rawArgs);
    if (!slots.length) {
        throw new Error(`${P} 当前草稿胶囊中没有可修补的代码正文槽位。`);
    }
    const slotMap = new Map(slots.map(s => [s.slot, s]));
    const grouped = new Map();

    for (let i = 0; i < steps.length; i += 1) {
        const step = steps[i];
        if (!step || typeof step !== 'object') {
            throw new Error(`${P} draftEdits[${i}] 必须是对象。`);
        }
        const rawSlot = step.slot ?? defaultSlot;
        let slotNum;
        if (rawSlot === undefined || rawSlot === null || rawSlot === '') {
            if (slots.length === 1) {
                slotNum = slots[0].slot;
            } else {
                const indexList = slots.map(s => `@${s.slot} (${s.label})`).join('、');
                throw new Error(`${P} 草稿包含 ${slots.length} 份正文，draftEdits[${i}] 请指定 slot（可用：${indexList}）。`);
            }
        } else {
            const cleaned = String(rawSlot).trim().replace(/^@/, '');
            slotNum = Number(cleaned);
            if (!Number.isInteger(slotNum) || !slotMap.has(slotNum)) {
                const indexList = slots.map(s => `@${s.slot}`).join('、');
                throw new Error(`${P} draftEdits[${i}] 指定的 slot=${rawSlot} 不存在（可用：${indexList}）。`);
            }
        }
        if (!grouped.has(slotNum)) grouped.set(slotNum, []);
        grouped.get(slotNum).push(step);
    }

    // 先在独立副本上完成所有 slot 的修补，任一失败即整组拒绝
    const patchedBySlot = new Map();
    const summaries = [];
    for (const [slotNum, slotSteps] of grouped.entries()) {
        const slotInfo = slotMap.get(slotNum);
        const patched = applyStepsToText(slotInfo.text, slotSteps, `@${slotNum}`);
        patchedBySlot.set(slotNum, { slotInfo, text: patched.text });
        summaries.push({
            slot: slotNum,
            label: slotInfo.label,
            applied: patched.appliedCount,
            lineCount: patched.lineCount,
        });
    }

    const nextArgs = clonePlain(rawArgs);
    for (const { slotInfo, text } of patchedBySlot.values()) {
        writeSlotText(nextArgs, slotInfo, text);
    }
    return {
        rawArgs: nextArgs,
        patchedSlots: summaries,
        slots: extractDraftSlots(command, nextArgs),
    };
}

// --- ReadCode(capsuleId) 按需查阅草稿 ---

function parseReadSlice(linesParam, totalLines) {
    if (!linesParam) {
        const end = Math.min(totalLines, 200);
        return { start: 1, end, truncated: totalLines > 200 };
    }
    const raw = String(linesParam).trim().toLowerCase();
    const headM = raw.match(/^head:(\d+)$/);
    if (headM) {
        const n = Math.max(1, Number(headM[1]));
        return { start: 1, end: Math.min(totalLines, n), truncated: totalLines > n };
    }
    const tailM = raw.match(/^tail:(\d+)$/);
    if (tailM) {
        const n = Math.max(1, Number(tailM[1]));
        return { start: Math.max(1, totalLines - n + 1), end: totalLines, truncated: totalLines > n };
    }
    const rangeM = raw.match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (rangeM) {
        const s = Math.max(1, Number(rangeM[1]));
        const e = rangeM[2] ? Math.min(totalLines, Number(rangeM[2])) : Math.min(totalLines, s);
        return { start: s, end: Math.max(s, e), truncated: false };
    }
    throw new Error(`${P} ReadCode(capsuleId) 的 lines="${linesParam}" 格式无效，支持 M-N / N / head:N / tail:N。`);
}

function formatNumberedSnippet(lines, startLine, endLine, { showLine = true, focusLine = null } = {}) {
    const s = Math.max(1, startLine);
    const e = Math.min(lines.length, endLine);
    const width = String(Math.max(e, 1)).length;
    const out = [];
    for (let ln = s; ln <= e; ln += 1) {
        const marker = focusLine === ln ? '→ ' : (focusLine !== null ? '  ' : '');
        const prefix = showLine ? `${String(ln).padStart(width, ' ')} | ` : '';
        out.push(`${marker}${prefix}${lines[ln - 1]}`);
    }
    return out.join('\n');
}

function renderDraftRead(capsule, args = {}) {
    const slots = extractDraftSlots(capsule.command, capsule.rawArgs);
    const showLine = args.showline === undefined ? true : !['false', '0', 'no'].includes(String(args.showline).toLowerCase());
    const context = Math.max(0, Math.min(10, Math.floor(Number(args.context) || 2)));
    const findQuery = args.find !== undefined ? String(args.find) : (args.search !== undefined ? String(args.search) : '');
    const rawSlot = args.slot;
    const linesParam = args.lines ? String(args.lines) : '';

    const header = [
        `## ReadCode · 草稿胶囊 \`${capsule.id}\`（revision ${capsule.revision || 1}）`,
        `- 来源命令：\`${capsule.command}\`${capsule.projectId ? ` · 工程 \`${capsule.projectId}\`` : ''}${capsule.frozen ? ` · 🔒 已冻结（${capsule.frozenReason || '状态未知'}）` : ''}`,
        slots.length ? `- 正文槽位（${slots.length}）：${slots.map(s => `\`@${s.slot}\` ${s.label}`).join('；')}` : '- 当前草稿无可编辑正文槽位。',
    ];

    if (!slots.length) {
        return {
            text: header.join('\n'),
            details: { command: 'ReadCode', mode: 'draft', capsuleId: capsule.id, revision: capsule.revision || 1, slots: [] },
        };
    }

    let targetSlots = slots;
    if (rawSlot !== undefined && rawSlot !== null && String(rawSlot).trim() !== '') {
        const num = Number(String(rawSlot).trim().replace(/^@/, ''));
        const found = slots.find(s => s.slot === num);
        if (!found) {
            throw new Error(`${P} 草稿胶囊 ${capsule.id} 不存在槽位 @${rawSlot}（可用：${slots.map(s => `@${s.slot}`).join('、')}）。`);
        }
        targetSlots = [found];
    }

    if (findQuery) {
        const needles = findQuery.split('|').map(s => s.trim()).filter(Boolean);
        const blocks = [];
        let totalHits = 0;
        for (const s of targetSlots) {
            const lines = splitLinesRaw(s.text);
            const hitLines = [];
            lines.forEach((lineText, idx) => {
                if (needles.some(n => lineText.includes(n))) hitLines.push(idx + 1);
            });
            if (!hitLines.length) continue;
            totalHits += hitLines.length;
            blocks.push(`### @${s.slot} · ${s.label}（命中 ${hitLines.length} 行）`);
            for (const ln of hitLines.slice(0, 12)) {
                blocks.push('```text\n' + formatNumberedSnippet(lines, ln - context, ln + context, { showLine, focusLine: ln }) + '\n```');
            }
            if (hitLines.length > 12) blocks.push(`- （另有 ${hitLines.length - 12} 处命中未展开）`);
        }
        header.push(`- 检索关键词：\`${findQuery}\` · 共命中 ${totalHits} 行`);
        return {
            text: [...header, '', ...(blocks.length ? blocks : ['- 未找到匹配行。'])].join('\n'),
            details: { command: 'ReadCode', mode: 'draft_find', capsuleId: capsule.id, revision: capsule.revision || 1, totalHits, slots: targetSlots.map(s => ({ slot: s.slot, label: s.label, lineCount: s.lineCount })) },
        };
    }

    // 多槽位且未指定 slot 与 lines：返回索引总览，避免把全部大段代码倾倒进上下文
    if (targetSlots.length > 1 && !linesParam) {
        const list = targetSlots.map(s => `- \`@${s.slot}\` · ${s.label}（${formatByteSize(s.bytes)}）`);
        return {
            text: [
                ...header,
                '',
                '### 槽位目录',
                ...list,
                '',
                `提示：传 \`slot=1, lines="1-80"\` 查看具体正文，或传 \`find="关键词"\` 跨槽位检索。`,
            ].join('\n'),
            details: { command: 'ReadCode', mode: 'draft_index', capsuleId: capsule.id, revision: capsule.revision || 1, slots: targetSlots.map(s => ({ slot: s.slot, label: s.label, lineCount: s.lineCount, bytes: s.bytes })) },
        };
    }

    const s = targetSlots[0];
    const lines = splitLinesRaw(s.text);
    const slice = parseReadSlice(linesParam, lines.length);
    const snippet = lines.length ? formatNumberedSnippet(lines, slice.start, slice.end, { showLine }) : '(空正文)';
    const footer = slice.truncated ? `\n- （已截断展示 L${slice.start}-${slice.end}/${lines.length}，可通过 lines="M-N" 翻页）` : '';
    return {
        text: [
            ...header,
            '',
            `### @${s.slot} · ${s.label}（L${slice.start}-${slice.end}/${lines.length}）`,
            '```text',
            snippet,
            '```' + footer,
        ].join('\n'),
        details: {
            command: 'ReadCode',
            mode: 'draft_slice',
            capsuleId: capsule.id,
            revision: capsule.revision || 1,
            slot: s.slot,
            startLine: slice.start,
            endLine: slice.end,
            totalLines: lines.length,
        },
    };
}

// --- P1-B: 语法错误 Source Map（候选文件行号 → 草稿 @slot 行号） ---

function extractSyntaxErrorsFromResult(result) {
    if (!result || typeof result !== 'object') return [];
    const list = [];
    const introduced = Array.isArray(result.review?.introduced) ? result.review.introduced : [];
    for (const item of introduced) {
        if (item && Number.isInteger(item.line) && item.line > 0) {
            list.push({
                line: item.line,
                column: item.column || null,
                message: item.message || result.message || '语法错误',
                ruleId: item.ruleId || null,
            });
        }
    }
    if (!list.length && Number.isInteger(result.line) && result.line > 0) {
        list.push({ line: result.line, column: null, message: result.message || '语法错误', ruleId: null });
    }
    return list;
}

function normalizeRelPath(p) {
    return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

function collectRawStepsForFile(command, rawArgs, targetFilePath) {
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    const normTarget = normalizeRelPath(targetFilePath);
    const slots = extractDraftSlots(command, args);
    const filesKey = findKeyCaseInsensitive(args, 'files');
    if (filesKey && args[filesKey] !== undefined) {
        let filesArr = args[filesKey];
        if (typeof filesArr === 'string') {
            try { filesArr = JSON.parse(filesArr); } catch { return { steps: [], slots }; }
        }
        if (Array.isArray(filesArr)) {
            for (let fIdx = 0; fIdx < filesArr.length; fIdx += 1) {
                const item = filesArr[fIdx];
                const pKey = findKeyCaseInsensitive(item, 'path') || findKeyCaseInsensitive(item, 'file') || findKeyCaseInsensitive(item, 'filepath');
                const itemPath = normalizeRelPath(pKey ? item[pKey] : '');
                if (normTarget && itemPath && itemPath !== normTarget) continue;
                const editsKey = findKeyCaseInsensitive(item, 'edits') || findKeyCaseInsensitive(item, 'steps');
                if (editsKey && item[editsKey] !== undefined) {
                    let arr = item[editsKey];
                    if (typeof arr === 'string') {
                        try { arr = JSON.parse(arr); } catch { return { steps: [], slots }; }
                    }
                    if (Array.isArray(arr)) {
                        const matchedSlots = slots.filter(s => s.fileIndex === fIdx);
                        return { steps: arr.map((step, sIdx) => ({ step, slot: matchedSlots.find(s => s.stepIndex === sIdx) || null })), slots };
                    }
                }
                const flatSlot = slots.find(s => s.fileIndex === fIdx && s.stepIndex === 0) || null;
                return { steps: [{ step: item, slot: flatSlot }], slots };
            }
        }
        return { steps: [], slots };
    }

    const editsKey = findKeyCaseInsensitive(args, 'edits') || findKeyCaseInsensitive(args, 'steps');
    if (editsKey && args[editsKey] !== undefined) {
        let arr = args[editsKey];
        if (typeof arr === 'string') {
            try { arr = JSON.parse(arr); } catch { return { steps: [], slots }; }
        }
        if (Array.isArray(arr)) {
            return { steps: arr.map((step, sIdx) => ({ step, slot: slots.find(s => s.stepIndex === sIdx) || null })), slots };
        }
    }
    return { steps: [{ step: args, slot: slots[0] || null }], slots };
}

/**
 * 在内存中模拟候选文件区间，建立 candidateLine → { slot, draftLine } 映射。
 * 任一步骤含符号定位或无法唯一锚定时放弃精确模拟并返回 null（诚实降级）。
 */
function buildCandidateSourceMap(diskText, stepSlotPairs) {
    if (typeof diskText !== 'string' || !stepSlotPairs.length) return null;
    const lines = splitLinesRaw(diskText);
    const ops = [];

    for (const { step, slot } of stepSlotPairs) {
        if (!step || typeof step !== 'object') return null;
        const opType = String(step.op || '').trim().toLowerCase();
        const sym = step.symbol !== undefined ? String(step.symbol).trim() : '';
        if (sym) return null; // 符号区间依赖 AST，避免在 JS 侧猜测偏移
        const bodyText = slot ? slot.text : '';
        const repLines = bodyText === '' ? [] : splitLinesRaw(bodyText);

        if (opType === 'insert' || step.after !== undefined || step.before !== undefined) {
            let insertAt;
            if (step.after !== undefined) {
                const raw = String(step.after).trim().toLowerCase();
                if (raw === 'end') insertAt = lines.length;
                else if (/^\d+$/.test(raw)) insertAt = Number(raw);
                else return null;
            } else if (step.before !== undefined) {
                const raw = String(step.before).trim();
                if (/^\d+$/.test(raw)) insertAt = Number(raw) - 1;
                else return null;
            } else return null;
            if (insertAt < 0 || insertAt > lines.length) return null;
            ops.push({ startIdx: insertAt, endIdx: insertAt, repLines, slot });
            continue;
        }
        if (typeof step.target === 'string' && step.target.length > 0) {
            const hits = findTargetMatchesInLines(lines, step.target);
            if (hits.length !== 1) return null;
            ops.push({ startIdx: hits[0].startIdx, endIdx: hits[0].endIdx, repLines, slot });
            continue;
        }
        const bounds = parseLineBounds(step);
        if (bounds) {
            try {
                const resolved = resolveLineRangeWithExpect(lines, bounds.start, bounds.end, step.expect, step.drift);
                ops.push({ startIdx: resolved.startIdx, endIdx: resolved.endIdx, repLines, slot });
                continue;
            } catch {
                return null;
            }
        }
        return null;
    }

    ops.sort((a, b) => (a.startIdx - b.startIdx) || (a.endIdx - b.endIdx));
    for (let i = 1; i < ops.length; i += 1) {
        if (ops[i].startIdx < ops[i - 1].endIdx) return null;
    }

    // 正向推进计算每段草稿在最终候选文件中的 1-based 行区间
    const segments = [];
    let delta = 0;
    for (const op of ops) {
        const candStartLine = op.startIdx + delta + 1;
        const candEndLine = candStartLine + op.repLines.length - 1;
        if (op.slot && op.repLines.length > 0) {
            segments.push({
                slot: op.slot,
                candStartLine,
                candEndLine,
                draftLineCount: op.repLines.length,
            });
        }
        delta += op.repLines.length - (op.endIdx - op.startIdx);
    }
    return { segments };
}

/**
 * 为语法拒绝回执生成 Source Map 反向定位与草稿局部源码片段。
 */
function buildSyntaxDraftFeedback({ command, rawArgs, capsuleId, revision = 1, projectId = null, result = null, readDiskText = null }) {
    const syntaxErrors = extractSyntaxErrorsFromResult(result);
    if (!syntaxErrors.length) return null;
    const slots = extractDraftSlots(command, rawArgs);
    if (!slots.length) return null;

    const cmd = String(command || '').toLowerCase();
    const firstErr = syntaxErrors[0];
    const filePath = result?.filePath || result?.files?.[0]?.filePath || slots[0]?.filePath || '';

    let mappedSlot = null;
    let mappedLine = null;
    let exact = false;

    if (cmd === 'createfile') {
        mappedSlot = slots[0];
        mappedLine = Math.min(Math.max(1, firstErr.line), Math.max(1, mappedSlot.lineCount));
        exact = true;
    } else if (typeof readDiskText === 'function' && filePath) {
        const diskText = readDiskText(filePath);
        if (typeof diskText === 'string') {
            const { steps } = collectRawStepsForFile(command, rawArgs, filePath);
            const sm = buildCandidateSourceMap(diskText, steps);
            if (sm) {
                const hit = sm.segments.find(seg => firstErr.line >= seg.candStartLine && firstErr.line <= seg.candEndLine);
                if (hit) {
                    mappedSlot = hit.slot;
                    mappedLine = firstErr.line - hit.candStartLine + 1;
                    exact = true;
                }
            }
        }
    }

    const lines = [];
    if (exact && mappedSlot && mappedLine) {
        const slotLines = splitLinesRaw(mappedSlot.text);
        const from = Math.max(1, mappedLine - 2);
        const to = Math.min(slotLines.length, mappedLine + 2);
        lines.push(`### 草稿语法定位（Source Map · revision ${revision}）`);
        if (cmd === 'createfile') {
            lines.push(`- 报错位置：\`${filePath || '新文件'}:${firstErr.line}${firstErr.column ? `:${firstErr.column}` : ''}\` → 草稿 \`@${mappedSlot.slot}:L${mappedLine}\``);
        } else {
            lines.push(`- 磁盘候选位置：\`${filePath}:${firstErr.line}${firstErr.column ? `:${firstErr.column}` : ''}\` → 对应草稿 \`@${mappedSlot.slot}:L${mappedLine}\`（${mappedSlot.label}）`);
        }
        lines.push('```text');
        lines.push(formatNumberedSnippet(slotLines, from, to, { showLine: true, focusLine: mappedLine }));
        lines.push('```');
        const cmdName = cmd === 'createfile' ? 'CreateFile' : 'EditCode';
        const slotPart = slots.length > 1 ? `"slot":${mappedSlot.slot},` : '';
        const focusText = JSON.stringify((slotLines[mappedLine - 1] || '').trim());
        lines.push(`可直接局部修补草稿，无需重写全文：`);
        lines.push(`${cmdName}(${projectId ? `projectId="${projectId}", ` : ''}capsuleId="${capsuleId}", draftRevision=${revision}, draftEdits=[{${slotPart}"start":${mappedLine},"end":${mappedLine},"expect":${focusText},"content":"<修正后代码>"}], reason="修复语法错误")`);
        return {
            mapped: true,
            slot: mappedSlot.slot,
            draftLine: mappedLine,
            candidateLine: firstErr.line,
            text: lines.join('\n'),
        };
    }

    // 诚实降级：无法唯一精确映射到草稿单行（如缺失括号导致错误报在原始代码尾部或符号偏移）
    const fallbackSlot = slots.find(s => normalizeRelPath(s.filePath) === normalizeRelPath(filePath)) || slots[0];
    lines.push(`### 草稿语法提示（revision ${revision}）`);
    lines.push(`- 候选文件 \`${filePath || '(未知)'}:${firstErr.line}\` 报语法错，未能精确映射到草稿单行（可能是括号/语句未闭合导致报错位置下移，或涉及符号偏移）。`);
    if (fallbackSlot) {
        const slotLines = splitLinesRaw(fallbackSlot.text);
        const tailFrom = Math.max(1, slotLines.length - 5);
        lines.push(`- 相关草稿 \`@${fallbackSlot.slot}\`（${fallbackSlot.label}）末尾参考：`);
        lines.push('```text');
        lines.push(formatNumberedSnippet(slotLines, tailFrom, slotLines.length, { showLine: true }));
        lines.push('```');
    }
    lines.push(`- 可先调用 \`ReadCode(${projectId ? `projectId="${projectId}", ` : ''}capsuleId="${capsuleId}"${slots.length > 1 && fallbackSlot ? `, slot=${fallbackSlot.slot}` : ''}, lines="...")\` 核对，再用 \`draftEdits\` 局部修补。`);
    return {
        mapped: false,
        slot: fallbackSlot ? fallbackSlot.slot : null,
        draftLine: null,
        candidateLine: firstErr.line,
        text: lines.join('\n'),
    };
}

/**
 * 为损坏的 edits/files 原始 JSON 字符串生成局部修补引导（P1-C）。
 */
function buildRawJsonDraftFeedback({ command, rawArgs, capsuleId, revision = 1, projectId = null }) {
    const slots = extractDraftSlots(command, rawArgs);
    const jsonSlot = slots.find(s => s.kind === 'raw_json');
    if (!jsonSlot) return null;
    const lines = splitLinesRaw(jsonSlot.text);
    const errLine = jsonSlot.parseError?.line || lines.length;
    const from = Math.max(1, errLine - 2);
    const to = Math.min(lines.length, errLine + 2);
    const out = [
        `### 草稿原始 JSON 修补引导（revision ${revision}）`,
        `- \`${jsonSlot.field}\` JSON 解析失败${jsonSlot.parseError?.line ? `（L${jsonSlot.parseError.line}:${jsonSlot.parseError.column || 1}）` : ''}，已将原始字符串保留为草稿槽位 \`@${jsonSlot.slot}\`（共 ${lines.length} 行）。`,
        '```text',
        formatNumberedSnippet(lines, from, to, { showLine: true, focusLine: errLine }),
        '```',
        `无需重发整段 JSON，可直接局部修补：`,
        `EditCode(${projectId ? `projectId="${projectId}", ` : ''}capsuleId="${capsuleId}", draftRevision=${revision}, draftEdits=[{"op":"insert","after":"end","content":"]"}], reason="修复 ${jsonSlot.field} JSON 闭合")`,
    ];
    return { slot: jsonSlot.slot, line: errLine, text: out.join('\n') };
}

module.exports = {
    extractDraftSlots,
    applyDraftEdits,
    renderDraftRead,
    buildCandidateSourceMap,
    buildSyntaxDraftFeedback,
    buildRawJsonDraftFeedback,
};
