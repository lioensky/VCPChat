// modules/shared/brace-path-mentions.js
// VChat 显式路径集语法 @{"path1" | "path2"} 词法解析器（UMD：主进程、传统脚本与 ES Module 通用）
// 核心设计不变量：
//   1. 原始反斜杠直通：绝不将 Windows 路径中的 \n \t \r \u 当作转义序列破坏；
//   2. 跨平台全兼容：原生支持 Windows (C:\, \\server\share)、Linux/macOS (/home, ~/proj, ./rel) 与活跃工作区相对路径；
//   3. 引号容错与防手抖：支持英文 "" ''、中文全角 “” ‘’、中英混搭引号（如 @{"D:\a.py”}）及无引号多路径（| ; , 、 换行 分隔）；
//      当检测到显式引号开头但未闭合（如 @{"D:\a.py} 或文末未闭合 @{"D:\a.py）时，精准回报 unclosed_quote 供 UI 提示保留草稿；
//   4. 零误伤免疫：自动跳过 Markdown 围栏代码块与行内代码；对颜文字（如 @{>_<}、(@{v}@)）及 PowerShell 哈希表（@{ Name = "foo" }）完全免疫。

(function installVCPBracePathMentions(root, factory) {
    'use strict';
    const api = factory();
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.VCPBracePathMentions = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function createVCPBracePathMentions() {
    'use strict';

    const OPEN_TO_CLOSE_QUOTES = new Map([
        ['"', new Set(['"', '”'])],
        ['“', new Set(['”', '"'])],
        ['”', new Set(['”', '"'])],
        ["'", new Set(["'", '’'])],
        ['‘', new Set(['’', "'"])],
        ['’', new Set(['’', "'"])],
    ]);

    const ALL_QUOTE_CHARS = new Set(['"', "'", '“', '”', '‘', '’']);
    const DELIMITER_CHARS = new Set([' ', '\t', '\r', '\n', ',', ';', '|', '，', '；', '、']);
    const PRECEDING_BOUNDARY_RE = /(?:^|[\s(（[【"'“‘，。、；：,;:])$/;

    /**
     * 扫描文本中的 Markdown 围栏代码块 (``` / ~~~) 与行内代码 (`...`) 区间，避免误解析代码讨论中的示例。
     */
    function collectCodeRanges(text) {
        const ranges = [];
        const len = text.length;
        let i = 0;

        while (i < len) {
            const ch = text[i];
            const atLineStart = i === 0 || text[i - 1] === '\n';
            if (atLineStart) {
                let indent = i;
                while (indent < len && (text[indent] === ' ' || text[indent] === '\t')) indent++;
                const fenceChar = text[indent];
                if (fenceChar === '`' || fenceChar === '~') {
                    let fenceEnd = indent;
                    while (fenceEnd < len && text[fenceEnd] === fenceChar) fenceEnd++;
                    const fenceLen = fenceEnd - indent;
                    if (fenceLen >= 3) {
                        const start = i;
                        let cursor = text.indexOf('\n', fenceEnd);
                        let closedEnd = len;
                        while (cursor !== -1) {
                            let linePos = cursor + 1;
                            while (linePos < len && (text[linePos] === ' ' || text[linePos] === '\t')) linePos++;
                            let closePos = linePos;
                            while (closePos < len && text[closePos] === fenceChar) closePos++;
                            if (closePos - linePos >= fenceLen) {
                                let tail = closePos;
                                while (tail < len && (text[tail] === ' ' || text[tail] === '\t' || text[tail] === '\r')) tail++;
                                if (tail >= len || text[tail] === '\n') {
                                    closedEnd = tail < len ? tail + 1 : len;
                                    break;
                                }
                            }
                            cursor = text.indexOf('\n', cursor + 1);
                        }
                        ranges.push([start, closedEnd]);
                        i = closedEnd;
                        continue;
                    }
                }
            }

            if (ch === '`') {
                let tickEnd = i;
                while (tickEnd < len && text[tickEnd] === '`') tickEnd++;
                const tickLen = tickEnd - i;
                const tickSeq = '`'.repeat(tickLen);
                let searchFrom = tickEnd;
                let matchedEnd = -1;
                while (searchFrom < len) {
                    const idx = text.indexOf(tickSeq, searchFrom);
                    if (idx === -1) break;
                    // 行内代码一般不跨空行；若同一段内闭合则记为代码区间
                    let afterIdx = idx + tickLen;
                    if (text[idx - 1] !== '`' && text[afterIdx] !== '`') {
                        matchedEnd = afterIdx;
                        break;
                    }
                    searchFrom = idx + 1;
                }
                if (matchedEnd !== -1) {
                    ranges.push([i, matchedEnd]);
                    i = matchedEnd;
                    continue;
                }
                i = tickEnd;
                continue;
            }
            i++;
        }
        return ranges;
    }

    function isIndexInRanges(index, ranges) {
        for (let i = 0; i < ranges.length; i++) {
            if (index >= ranges[i][0] && index < ranges[i][1]) return true;
            if (ranges[i][0] > index) break;
        }
        return false;
    }

    /**
     * 启发式判定无引号词元是否形似跨平台文件路径（排除颜文字 @{>_<}、模板变量 @{foo} 与算式）。
     */
    function looksLikeFilesystemPath(token) {
        if (typeof token !== 'string') return false;
        const trimmed = token.trim();
        if (!trimmed || trimmed.length > 1024) return false;
        // 排除颜文字、比较运算符、PowerShell 赋值与通配符
        if (/[<>=^*?|`ωツ≧≦´｀]/.test(trimmed)) return false;

        // 1. file:// URL
        if (/^file:\/\//i.test(trimmed)) return true;
        // 2. Windows 盘符绝对路径 (C:\... 或 C:/...) 或 UNC 路径 (\\server\share\...)
        if (/^[a-zA-Z]:[\\/]/.test(trimmed) || /^\\\\[^\\/]+[\\/]/.test(trimmed)) return true;
        // 3. Linux / macOS 根路径 (/etc/hosts, /Users/..., /home/...)、主目录 (~/..., ~\...) 或显式相对路径 (./..., ../...)
        if (/^(?:\/[^/\s]|~[\\/]|(?:\.\.?)[\\/])/.test(trimmed)) return true;
        // 4. 含路径分隔符的相对路径 (src/main.rs, modules\a.js)
        if (/[/\\]/.test(trimmed) && /^[^\s/\\].*[^\s/\\]$/.test(trimmed)) return true;
        // 5. 单纯带常见文件扩展名的文件名 (README.md, Cargo.toml, .gitignore, Makefile)
        if (/^(?:\.[a-zA-Z0-9_-]{2,20}|[\w\u4e00-\u9fa5.-]+\.[a-zA-Z0-9]{1,12})$/.test(trimmed)) return true;

        return false;
    }

    /**
     * 解析单个花括号内部 body（不含首尾 @{ 与 }）。
     * 返回：
     * - { kind: 'paths', paths: string[] }
     * - { kind: 'error', errorKind: 'unclosed_quote' | 'empty_path', message: string }
     * - { kind: 'ignore' } (如 PowerShell @{ Name = "foo" } 或颜文字 @{>_<})
     */
    function parseBraceInner(innerRaw) {
        const trimmed = innerRaw.trim();
        if (!trimmed) return { kind: 'ignore' };

        const hasAnyQuote = /["'“”‘’]/.test(trimmed);

        if (hasAnyQuote) {
            const paths = [];
            let i = 0;
            const n = trimmed.length;

            while (i < n) {
                while (i < n && DELIMITER_CHARS.has(trimmed[i])) i++;
                if (i >= n) break;

                const ch = trimmed[i];
                if (OPEN_TO_CLOSE_QUOTES.has(ch)) {
                    const allowedClose = OPEN_TO_CLOSE_QUOTES.get(ch);
                    const contentStart = i + 1;
                    let cursor = contentStart;
                    let closeAt = -1;

                    while (cursor < n) {
                        const c = trimmed[cursor];
                        if (allowedClose.has(c)) {
                            const nextChar = cursor + 1 < n ? trimmed[cursor + 1] : '';
                            // 右引号后紧跟分隔符或到达末尾，即视为该路径闭合（兼容文件名中含单撇号如 O'Reilly.md）
                            if (cursor + 1 === n || DELIMITER_CHARS.has(nextChar) || ALL_QUOTE_CHARS.has(nextChar)) {
                                closeAt = cursor;
                                break;
                            }
                        }
                        cursor++;
                    }

                    if (closeAt === -1) {
                        // 检查引号前是否其实是 PowerShell 哈希表键赋值；此处首字符本身是引号，看后续是否有 =？
                        // 若形如 @{"a" = 1} 属于脚本语法，否则属于路径引号未闭合
                        return {
                            kind: 'error',
                            errorKind: 'unclosed_quote',
                            message: `路径引用 @{${trimmed.slice(0, 60)}${trimmed.length > 60 ? '...' : ''}} 中的引号未闭合，请补全引号后再发送`,
                        };
                    }

                    const extracted = trimmed.slice(contentStart, closeAt).trim();
                    const afterQuote = closeAt + 1;
                    let probe = afterQuote;
                    while (probe < n && (trimmed[probe] === ' ' || trimmed[probe] === '\t')) probe++;
                    // PowerShell / JSON 键值对免疫：@{"Key" = "Val"} 或 @{"Key": "Val"}
                    if (probe < n && (trimmed[probe] === '=' || trimmed[probe] === ':')) {
                        return { kind: 'ignore' };
                    }

                    if (extracted) {
                        paths.push(extracted);
                    }
                    i = closeAt + 1;
                } else {
                    // 存在引号，但当前段未加引号：检查是否为 PowerShell @{ Name = "foo" }
                    let segEnd = i;
                    while (segEnd < n && !DELIMITER_CHARS.has(trimmed[segEnd]) && !ALL_QUOTE_CHARS.has(trimmed[segEnd])) {
                        if (trimmed[segEnd] === '=') {
                            return { kind: 'ignore' };
                        }
                        segEnd++;
                    }
                    let lookahead = segEnd;
                    while (lookahead < n && (trimmed[lookahead] === ' ' || trimmed[lookahead] === '\t')) lookahead++;
                    if (lookahead < n && trimmed[lookahead] === '=') {
                        return { kind: 'ignore' };
                    }
                    // 允许混合书写（部分路径带引号、部分未带空格的路径漏了引号）
                    const bareToken = trimmed.slice(i, segEnd).trim();
                    if (!looksLikeFilesystemPath(bareToken)) {
                        return { kind: 'ignore' };
                    }
                    paths.push(bareToken);
                    i = segEnd;
                }
            }

            if (paths.length === 0) return { kind: 'ignore' };
            return { kind: 'paths', paths };
        }

        // 完全无引号模式：按 | ; , 、 或换行切分（保留单个路径内部的空格，如 @{D:\My Work\demo.py}）
        if (trimmed.includes('=')) return { kind: 'ignore' };
        const segments = trimmed
            .split(/[|;,，；、\r\n]+/)
            .map(s => s.trim())
            .filter(Boolean);
        if (segments.length === 0) return { kind: 'ignore' };
        if (segments.every(looksLikeFilesystemPath)) {
            return { kind: 'paths', paths: segments };
        }
        return { kind: 'ignore' };
    }

    /**
     * 判断当前输入框光标是否处于未闭合的 @{... 块内部，用于让 @笔记/工作区联想框静默避让。
     */
    function isCursorInsideBraceMention(text, cursorPos = text?.length ?? 0) {
        if (typeof text !== 'string' || !text) return false;
        const pos = Math.max(0, Math.min(text.length, Number(cursorPos) || 0));
        const codeRanges = collectCodeRanges(text);
        if (isIndexInRanges(Math.max(0, pos - 1), codeRanges)) return false;

        const before = text.slice(0, pos);
        const lastOpen = before.lastIndexOf('@{');
        if (lastOpen === -1) return false;
        if (isIndexInRanges(lastOpen, codeRanges)) return false;

        const prefix = before.slice(0, lastOpen);
        if (!PRECEDING_BOUNDARY_RE.test(prefix)) return false;

        const sinceOpen = before.slice(lastOpen + 2);
        // 若中间在非引号状态下已经闭合了 '}'，则光标已不在 @{...} 内部
        let inQuote = null;
        for (let i = 0; i < sinceOpen.length; i++) {
            const ch = sinceOpen[i];
            if (inQuote) {
                if (inQuote.has(ch)) inQuote = null;
            } else if (OPEN_TO_CLOSE_QUOTES.has(ch)) {
                inQuote = OPEN_TO_CLOSE_QUOTES.get(ch);
            } else if (ch === '}') {
                return false;
            }
        }
        return true;
    }

    /**
     * 扫描整段消息草稿，提取所有有效的 @{...} 路径块，同时返回剥除这些语法块后的干净正文与语法诊断错误。
     */
    function parseBracePathMentions(text) {
        if (typeof text !== 'string' || !text.includes('@{')) {
            return {
                hasMentions: false,
                paths: [],
                blocks: [],
                errors: [],
                cleanedText: typeof text === 'string' ? text : '',
            };
        }

        const codeRanges = collectCodeRanges(text);
        const blocks = [];
        const errors = [];
        const allPaths = [];
        const len = text.length;
        let searchFrom = 0;

        while (searchFrom < len) {
            const atIdx = text.indexOf('@{', searchFrom);
            if (atIdx === -1) break;

            if (isIndexInRanges(atIdx, codeRanges)) {
                searchFrom = atIdx + 2;
                continue;
            }

            const prefix = text.slice(0, atIdx);
            if (!PRECEDING_BOUNDARY_RE.test(prefix)) {
                searchFrom = atIdx + 2;
                continue;
            }

            // 查找匹配的 '}'：同时兼顾引号闭合与手抖漏写右引号直接写 '}' 的场景
            let cursor = atIdx + 2;
            let activeCloseSet = null;
            let closeBraceIdx = -1;
            let rawFirstBraceIdx = -1;

            while (cursor < len) {
                const ch = text[cursor];
                if (ch === '}' && rawFirstBraceIdx === -1) {
                    rawFirstBraceIdx = cursor;
                }
                if (activeCloseSet) {
                    if (activeCloseSet.has(ch)) {
                        const nextCh = cursor + 1 < len ? text[cursor + 1] : '';
                        if (cursor + 1 === len || nextCh === '}' || DELIMITER_CHARS.has(nextCh) || ALL_QUOTE_CHARS.has(nextCh)) {
                            activeCloseSet = null;
                        }
                    }
                } else if (OPEN_TO_CLOSE_QUOTES.has(ch)) {
                    activeCloseSet = OPEN_TO_CLOSE_QUOTES.get(ch);
                } else if (ch === '}') {
                    closeBraceIdx = cursor;
                    break;
                }
                cursor++;
            }

            if (closeBraceIdx === -1) {
                // 到达文末仍未闭合：若用户在 '}' 前漏了右引号（如 @{"D:\a.py}），rawFirstBraceIdx 存在！
                if (rawFirstBraceIdx !== -1) {
                    const rawInner = text.slice(atIdx + 2, rawFirstBraceIdx);
                    const check = parseBraceInner(rawInner);
                    if (check.kind === 'error') {
                        errors.push({
                            start: atIdx,
                            end: rawFirstBraceIdx + 1,
                            raw: text.slice(atIdx, rawFirstBraceIdx + 1),
                            kind: check.errorKind,
                            message: check.message,
                        });
                    }
                    searchFrom = rawFirstBraceIdx + 1;
                    continue;
                }

                // 连 '}' 都漏了，但明确写了 @{"D:\... 形式的路径前缀
                const tail = text.slice(atIdx + 2).trim();
                if (/^["'“‘]/.test(tail) && !tail.includes('=') && looksLikeFilesystemPath(tail.slice(1).replace(/["'“”‘’]+$/, ''))) {
                    errors.push({
                        start: atIdx,
                        end: len,
                        raw: text.slice(atIdx),
                        kind: 'unclosed_brace',
                        message: `路径引用 ${text.slice(atIdx, Math.min(len, atIdx + 60))} 未闭合花括号 "}" 或引号，请补全后再发送`,
                    });
                }
                break;
            }

            const inner = text.slice(atIdx + 2, closeBraceIdx);
            const parsed = parseBraceInner(inner);
            if (parsed.kind === 'paths') {
                blocks.push({
                    start: atIdx,
                    end: closeBraceIdx + 1,
                    raw: text.slice(atIdx, closeBraceIdx + 1),
                    paths: parsed.paths,
                });
                for (const p of parsed.paths) {
                    if (!allPaths.includes(p)) allPaths.push(p);
                }
            } else if (parsed.kind === 'error') {
                errors.push({
                    start: atIdx,
                    end: closeBraceIdx + 1,
                    raw: text.slice(atIdx, closeBraceIdx + 1),
                    kind: parsed.errorKind,
                    message: parsed.message,
                });
            }

            searchFrom = closeBraceIdx + 1;
        }

        let cleanedText = text;
        if (blocks.length > 0) {
            let out = '';
            let lastPos = 0;
            for (const block of blocks) {
                let left = text.slice(lastPos, block.start);
                const rightStartsNewline = text[block.end] === '\n' || text[block.end] === '\r';
                const leftAtLineStart = left.length === 0 || left.endsWith('\n');
                // 若该 @{} 独占一行，顺手收起多余空行；若在句中则收敛多余双空格
                out += left;
                lastPos = block.end;
                if (leftAtLineStart && rightStartsNewline) {
                    if (text[lastPos] === '\r' && text[lastPos + 1] === '\n') lastPos += 2;
                    else if (text[lastPos] === '\n') lastPos += 1;
                }
            }
            out += text.slice(lastPos);
            cleanedText = out.replace(/[ \t]{2,}/g, ' ').trim();
        }

        return {
            hasMentions: blocks.length > 0,
            paths: allPaths,
            blocks,
            errors,
            cleanedText,
        };
    }

    return Object.freeze({
        collectCodeRanges,
        looksLikeFilesystemPath,
        isCursorInsideBraceMention,
        parseBracePathMentions,
    });
});