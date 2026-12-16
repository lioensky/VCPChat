/**
 * modules/ui-system/side-pane/terminalSearchHighlights.js
 * 提示行打开时，给可见行加两种着色（xterm decoration，不改 PTY 内容、链接、选区和折行）：
 * - PowerShell 提示符 `PS 路径>` 的路径变暗、`>` 用绿色；
 * - 上一条命令是 rg / grep / git grep / Select-String 时，结果行里的行号变暗、命中的词用绿色。
 * 只认字面量的搜索词（可用 | 分隔），命令里的正则一律不拿来执行。颜色取终端当前配色。
 */

'use strict';

const FALLBACK = { brightBlack: '#737373', brightGreen: '#16a34a' };

// Only literal alternatives. Never execute a regex taken from a terminal command.
const LITERAL = /^[\w.:| \-\u3400-\u9fff]{1,120}$/;
// rg / grep options that take a separate value (the value is not the pattern).
const VALUE_OPTIONS = new Set(['-g', '--glob', '--iglob', '-t', '--type', '-T', '--type-not', '-f', '--file',
    '-A', '-B', '-C', '-m', '--max-count', '-j', '--threads', '-M', '--max-columns', '--max-depth', '-d',
    '--encoding', '-E', '--color', '--colors', '--sort', '--sortr', '--include', '--exclude']);
const unquote = word => /^(['"])(.*)\1$/s.exec(word)?.[2] ?? word;

function patternOf(words) {
    const name = words[0]?.toLowerCase();
    if (name === 'select-string' || name === 'sls') {
        for (let i = 1; i < words.length; i++) {
            if (/^-pa(t(t(e(r(n)?)?)?)?)?$/i.test(words[i])) return words[i + 1];
        }
        return words.slice(1).find(word => !word.startsWith('-'));
    }
    const rest = name === 'git' && words[1]?.toLowerCase() === 'grep' ? words.slice(2)
        : name === 'rg' || name === 'grep' ? words.slice(1) : null;
    if (!rest) return undefined;
    for (let i = 0; i < rest.length; i++) {
        const word = rest[i];
        if (word === '-e' || word === '--regexp') return rest[i + 1];
        if (word === '--') return rest[i + 1];
        if (VALUE_OPTIONS.has(word)) { i++; continue; }
        if (word.startsWith('-')) continue;
        return word;
    }
    return undefined;
}

export function searchTerms(command) {
    // Only the last command of a `a; b` line, and only before a pipe.
    const segment = splitPipe(String(command).split(';').pop());
    const words = segment.trim().match(/'[^']*'|"[^"]*"|\S+/g) || [];
    const raw = patternOf(words);
    if (!raw) return [];
    const pattern = unquote(raw);
    return LITERAL.test(pattern) ? pattern.split('|').map(term => term.trim()).filter(Boolean).slice(0, 12) : [];
}

// `rg 'a|b' src | head`: a pipe inside quotes belongs to the pattern; split only on a bare pipe.
function splitPipe(text) {
    let quote = '';
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) { if (ch === quote) quote = ''; continue; }
        if (ch === '\'' || ch === '"') quote = ch;
        else if (ch === '|') return text.slice(0, i);
    }
    return text;
}

// A result line: optional path (a Windows drive letter included), then `line:`.
export const LOCATION = /^(?:(?:[A-Za-z]:)?[^:\r\n]*:)?(\d+):/;

export function mountSearchHighlights(term, { getColors = () => term.options?.theme } = {}) {
    if (!term.registerMarker || !term.registerDecoration || !term.onWriteParsed) return null;
    const original = term.options.allowProposedApi;
    term.options.allowProposedApi = true;
    let frame, disposed = false;
    const painted = new Map();
    function clear() {
        for (const marker of painted.values()) marker.dispose();
        painted.clear();
    }
    function draw() {
        frame = undefined;
        if (disposed) return;
        const b = term.buffer.active;
        if (b.type !== 'normal') { clear(); return; }
        // xterm moves live markers when scrollback trims. Index their current
        // rows before matching, otherwise one new line rebuilds the whole viewport.
        const stale = new Map();
        for (const [key, marker] of painted) {
            if (marker.isDisposed) continue;
            const current = marker.line + key.slice(key.indexOf(':'));
            if (stale.has(current)) marker.dispose();
            else stale.set(current, marker);
        }
        painted.clear();
        const paint = (y, x, width, color) => {
            if (!width || x + width > term.cols || count >= 192) return;
            const key = `${y}:${x}:${width}:${color}`;
            if (painted.has(key)) return;
            count++;
            const old = stale.get(key);
            if (old) {
                stale.delete(key);
                painted.set(key, old);
                return;
            }
            const marker = term.registerMarker(y - b.baseY - b.cursorY);
            if (!marker) return;
            if (term.registerDecoration({ marker, x, width, foregroundColor: color })) painted.set(key, marker);
            else marker.dispose();
        };
        const theme = getColors() || {};
        const colors = { brightBlack: theme.brightBlack || FALLBACK.brightBlack, brightGreen: theme.brightGreen || FALLBACK.brightGreen };
        let terms = [], count = 0;
        for (let y = Math.max(0, b.viewportY - 32); y < b.viewportY + term.rows; y++) {
            const line = b.getLine(y);
            if (!line || line.isWrapped) continue;
            const prompt = /^PS [A-Za-z]:[\\/]/.test(line.translateToString(true));
            if (!prompt && !terms.length) continue;
            const rows = [line];
            while (rows.length < 8) {
                const next = b.getLine(y + rows.length);
                if (!next?.isWrapped) break;
                rows.push(next);
            }
            const text = rows.map(row => row.translateToString(false)).join('').trimEnd();
            const prefix = prompt && /^PS [A-Za-z]:[\\/][^>]*>/.exec(text)?.[0];
            if (prompt) terms = prefix ? searchTerms(text.slice(prefix.length)) : [];
            if (y + rows.length <= b.viewportY) continue;
            const location = !prompt && terms.length && LOCATION.exec(text);
            if (!prefix && !location) continue;
            // Map string offsets back to terminal cells, including CJK widths and combining marks.
            const cells = [];
            for (const [i, row] of rows.entries()) {
                for (let x = 0; x < term.cols && cells.length < text.length; x++) {
                    const cell = row.getCell(x);
                    if (!cell?.getWidth()) continue;
                    for (let j = 0; j < (cell.getChars().length || 1); j++) cells.push(i * term.cols + x);
                }
            }
            const range = (from, to, color) => {
                const end = cells[to] ?? (cells[to - 1] + 1);
                for (let pos = cells[from]; pos < end;) {
                    const x = pos % term.cols;
                    const width = Math.min(end - pos, term.cols - x);
                    const row = y + Math.floor(pos / term.cols);
                    if (row >= b.viewportY && row < b.viewportY + term.rows) paint(row, x, width, color);
                    pos += width;
                }
            };
            if (prefix) {
                range(0, prefix.length - 1, colors.brightBlack);
                range(prefix.length - 1, prefix.length, colors.brightGreen);
                continue;
            }
            const start = location[0].length;
            range(start - location[1].length - 1, start - 1, colors.brightBlack);
            for (const word of terms) {
                for (let index = text.indexOf(word, start); index >= 0 && count < 192; index = text.indexOf(word, index + word.length)) {
                    const pos = cells[index];
                    if (rows[Math.floor(pos / term.cols)]?.getCell(pos % term.cols)?.isFgDefault()) {
                        range(index, index + word.length, colors.brightGreen);
                    }
                }
            }
        }
        for (const marker of stale.values()) marker.dispose();
    }
    const schedule = () => {
        if (!disposed && frame === undefined) frame = requestAnimationFrame(draw);
    };
    const events = [term.onWriteParsed(schedule), term.onScroll(schedule), term.onResize(schedule)];
    schedule();
    return () => {
        disposed = true;
        if (frame !== undefined) cancelAnimationFrame(frame);
        for (const sub of events) sub.dispose();
        clear();
        term.options.allowProposedApi = original;
    };
}
