// modules/shared/code-context-format.js
// 施工台与侧栏代码视窗共享的代码上下文格式化与安全切片工具（UMD：经典脚本 / ESM / Node 单测通用）

(function installVCPCodeContextFormat(root, factory) {
    'use strict';
    const api = factory();
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.VCPCodeContextFormat = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function createVCPCodeContextFormat() {
    'use strict';

    const LARGE_SELECTION_LINES = 400;
    const LARGE_SELECTION_CHARS = 24000;

    const EXT_LANG_MAP = Object.freeze({
        js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx',
        ts: 'typescript', tsx: 'tsx', json: 'json', jsonc: 'json',
        py: 'python', rs: 'rust', go: 'go', java: 'java', kt: 'kotlin',
        cs: 'csharp', c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', cc: 'cpp',
        html: 'html', htm: 'html', xml: 'xml', svg: 'xml', vue: 'vue',
        css: 'css', scss: 'scss', less: 'less',
        md: 'markdown', sql: 'sql', sh: 'bash', bash: 'bash', zsh: 'bash',
        ps1: 'powershell', bat: 'batch', cmd: 'batch',
        yml: 'yaml', yaml: 'yaml', toml: 'toml', ini: 'ini', lua: 'lua',
    });

    function inferFenceLanguage(relPath, fallback = '') {
        if (typeof fallback === 'string' && fallback.trim() && fallback !== 'plaintext' && fallback !== 'text/plain') {
            return fallback.trim().toLowerCase();
        }
        const str = String(relPath || '').trim();
        const base = str.split(/[\\/]/).pop() || '';
        const dot = base.lastIndexOf('.');
        if (dot > 0) {
            const ext = base.slice(dot + 1).toLowerCase();
            if (EXT_LANG_MAP[ext]) return EXT_LANG_MAP[ext];
        }
        return '';
    }

    /**
     * 扫描文本内部最长连续反引号数量 k，外层返回 max(3, k + 1) 个反引号，彻底杜绝 Markdown 围栏自指逃逸。
     */
    function escalateCodeFence(text) {
        const str = String(text || '');
        const matches = str.match(/`+/g);
        let longest = 0;
        if (matches) {
            for (const seq of matches) {
                if (seq.length > longest) longest = seq.length;
            }
        }
        return '`'.repeat(Math.max(3, longest + 1));
    }

    /**
     * 判断行号注释前缀风格，确保代码块内首行溯源既不破坏高亮也一目了然。
     */
    function commentLineFor(lang, body) {
        const l = String(lang || '').toLowerCase();
        if (['python', 'bash', 'shell', 'powershell', 'yaml', 'toml', 'ini', 'dockerfile', 'ruby'].includes(l)) {
            return `# ${body}`;
        }
        if (['sql', 'lua', 'haskell'].includes(l)) {
            return `-- ${body}`;
        }
        if (['html', 'xml', 'svg', 'markdown', 'vue'].includes(l)) {
            return `<!-- ${body} -->`;
        }
        if (['css', 'scss', 'less'].includes(l)) {
            return `/* ${body} */`;
        }
        return `// ${body}`;
    }

    function formatLocationAnchor({ workspaceAlias = '', relPath = '', startLine = null, endLine = null, bufferState = 'clean' } = {}) {
        const cleanRel = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
        const prefix = workspaceAlias ? `[${workspaceAlias}] ` : '';
        let lineTag = '';
        const s = Number(startLine);
        const e = Number(endLine);
        if (Number.isInteger(s) && s > 0) {
            lineTag = Number.isInteger(e) && e > s ? `#L${s}-L${e}` : `#L${s}`;
        }
        let stateNote = '';
        if (bufferState === 'dirty') stateNote = ' (编辑器未保存草稿)';
        else if (bufferState === 'diff-before') stateNote = ' (改动前旧版)';
        else if (bufferState === 'diff-after') stateNote = ' (改动后新版)';
        else if (bufferState === 'diff-hunk') stateNote = ' (施工节点快照 Diff)';
        return `${prefix}${cleanRel}${lineTag}${stateNote}`.trim();
    }

    /**
     * 将选区代码格式化为带工作区别名、相对路径、精确起止行号与防逃逸围栏的文本块。
     */
    function formatCodeSnippetBlock({
        workspaceAlias = '',
        relPath = '',
        startLine = null,
        endLine = null,
        language = '',
        snippetText = '',
        bufferState = 'clean',
    } = {}) {
        const lang = inferFenceLanguage(relPath, language);
        const rawCode = String(snippetText ?? '').replace(/\r\n?/g, '\n').replace(/\n$/, '');
        const anchor = formatLocationAnchor({ workspaceAlias, relPath, startLine, endLine, bufferState });
        const headerLine = anchor ? commentLineFor(lang, anchor) : '';
        const payload = headerLine ? `${headerLine}\n${rawCode}` : rawCode;
        const fence = escalateCodeFence(payload);
        return `${fence}${lang}\n${payload}\n${fence}`;
    }

    /**
     * 将语法问题面板的单条报错与上下文代码段格式化为一键问诊文本。
     */
    function formatDiagnosticPrompt({
        workspaceAlias = '',
        relPath = '',
        language = '',
        diagnostic = {},
        snippetText = '',
        startLine = null,
        endLine = null,
        bufferState = 'clean',
    } = {}) {
        const sevLabel = diagnostic?.severity === 'warning' ? '警告' : '错误';
        const lineNum = Number(diagnostic?.line) || Number(startLine) || 1;
        const colNum = Number(diagnostic?.column) || 1;
        const msg = String(diagnostic?.message || '语法检查发现问题').trim();
        const anchor = formatLocationAnchor({ workspaceAlias, relPath, startLine: lineNum, bufferState });
        const header = `请协助排查 ${anchor}（行 ${lineNum}，列 ${colNum}）的${sevLabel}：${msg}`;
        if (!snippetText) return header;
        const block = formatCodeSnippetBlock({
            workspaceAlias,
            relPath,
            startLine,
            endLine,
            language,
            snippetText,
            bufferState,
        });
        return `${header}\n${block}`;
    }

    /**
     * 从完整文本按 1-based 闭区间 [startLine, endLine] 精确切片。
     */
    function extractLineRangeFromText(fullText, startLine, endLine) {
        const lines = String(fullText ?? '').replace(/\r\n?/g, '\n').split('\n');
        const total = lines.length;
        const s = Math.max(1, Math.min(total, Number(startLine) || 1));
        const e = Math.max(s, Math.min(total, Number(endLine) || s));
        return {
            startLine: s,
            endLine: e,
            text: lines.slice(s - 1, e).join('\n'),
        };
    }

    /**
     * 检查选区是否过大（>400 行或 >24,000 字符），供 UI 引导转为零复制整文件引用 + 行号提示。
     */
    function inspectSelectionScale(text) {
        const str = String(text || '');
        const chars = str.length;
        const lines = str ? str.split(/\r?\n/).length : 0;
        const isLarge = lines > LARGE_SELECTION_LINES || chars > LARGE_SELECTION_CHARS;
        return { lines, chars, isLarge, maxLines: LARGE_SELECTION_LINES, maxChars: LARGE_SELECTION_CHARS };
    }

    function normalizePathKey(filePath) {
        if (typeof filePath !== 'string' || !filePath) return '';
        let cleaned = filePath.trim();
        if (cleaned.startsWith('file://')) {
            cleaned = cleaned.slice(7);
            try { cleaned = decodeURIComponent(cleaned); } catch { /* ignore */ }
            if (/^\/[a-zA-Z]:/.test(cleaned)) cleaned = cleaned.slice(1);
        }
        return /^[a-zA-Z]:[\\/]|\\/.test(cleaned)
            ? cleaned.replace(/\\/g, '/').toLowerCase()
            : cleaned;
    }

    /**
     * 将施工台节点的改动前后快照压缩为有界、带上下文的统一 Diff 片段（供「引用到对话」投递）。
     */
    function formatUnifiedNodeDiffSnippet({ beforeText = '', afterText = '', op = 'edit', maxLines = 160 } = {}) {
        const norm = s => String(s ?? '').replace(/\r\n?/g, '\n');
        const aRaw = norm(beforeText);
        const bRaw = norm(afterText);
        const a = aRaw ? aRaw.replace(/\n$/, '').split('\n') : [];
        const b = bRaw ? bRaw.replace(/\n$/, '').split('\n') : [];

        if (!a.length && !b.length) return `@@ (${op}: 空内容快照) @@`;
        let prefix = 0;
        while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
            prefix += 1;
        }
        let ae = a.length;
        let be = b.length;
        while (ae > prefix && be > prefix && a[ae - 1] === b[be - 1]) {
            ae -= 1;
            be -= 1;
        }
        if (prefix === ae && prefix === be) {
            return '@@ 快照文本无行级差异 @@';
        }
        const ctx = 3;
        const ctxStart = Math.max(0, prefix - ctx);
        const aCtxEnd = Math.min(a.length, ae + ctx);
        const bCtxEnd = Math.min(b.length, be + ctx);

        const out = [
            `@@ -${ctxStart + 1},${Math.max(0, aCtxEnd - ctxStart)} +${ctxStart + 1},${Math.max(0, bCtxEnd - ctxStart)} @@`,
        ];
        for (let i = ctxStart; i < prefix; i++) out.push(` ${a[i]}`);
        for (let i = prefix; i < ae; i++) out.push(`-${a[i]}`);
        for (let i = prefix; i < be; i++) out.push(`+${b[i]}`);
        for (let i = be; i < bCtxEnd; i++) out.push(` ${b[i]}`);

        if (out.length > maxLines) {
            const omitted = out.length - maxLines;
            return `${out.slice(0, maxLines).join('\n')}\n... (已折叠其余 ${omitted} 行快照差异)`;
        }
        return out.join('\n');
    }

    return Object.freeze({
        LARGE_SELECTION_LINES,
        LARGE_SELECTION_CHARS,
        inferFenceLanguage,
        escalateCodeFence,
        formatLocationAnchor,
        formatCodeSnippetBlock,
        formatDiagnosticPrompt,
        formatUnifiedNodeDiffSnippet,
        extractLineRangeFromText,
        inspectSelectionScale,
        normalizePathKey,
    });
});