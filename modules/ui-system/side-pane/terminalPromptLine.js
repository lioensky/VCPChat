/**
 * modules/ui-system/side-pane/terminalPromptLine.js
 * 侧栏终端上方的一行提示（设置 → 终端提示行，默认关）：当前目录、Git 分支与改动数、AI 最近一条命令的结果。
 * 目录从屏幕上的 PowerShell 提示符读，只读不写，不往 shell 发任何输入，也不抢焦点；
 * 只有目录正好是已登记工作区的根目录时才查 Git（子目录可能是另一个仓库）。
 */

'use strict';

import { mountSearchHighlights } from './terminalSearchHighlights.js';
import { getCommandRunsSource } from '../sources/terminal-command-runs.js';

const FALLBACK = { brightBlack: '#737373', brightGreen: '#16a34a', brightRed: '#dc2626' };
const normalize = path => path.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();

export function readPrompt(term) {
    const buffer = term.buffer.active;
    if (buffer.type !== 'normal') return null;
    let row = buffer.baseY + buffer.cursorY;
    let text = '';
    for (let n = 0; n < 8 && row >= 0; n++, row--) {
        const line = buffer.getLine(row);
        if (!line) return null;
        text = line.translateToString(true) + text;
        if (!line.isWrapped) break;
    }
    return /^PS ([A-Za-z]:[\\/][^>\r\n]*)>\s*$/.exec(text)?.[1] || null;
}

export function runLabel(run, colors = FALLBACK) {
    if (!run) return null;
    const { status, receipt } = run;
    if (status === 'running' || status === 'running_detached') return ['◷', colors.brightBlack];
    if (status !== 'completed') return ['× ' + status, colors.brightRed];
    if (!Number.isFinite(receipt?.durationMs) || !Number.isInteger(receipt.errorCount)) return null;
    const failed = receipt.errorCount || receipt.terminatingError || receipt.nativeExitCode;
    const ms = receipt.durationMs;
    const elapsed = ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
    return failed ? [`✗ ${receipt.nativeExitCode || '错误'}  ${elapsed}`, colors.brightRed] : [`✓ ${elapsed}`, colors.brightGreen];
}

export function mountPromptLine({ api, term, screen, workspaces, session }) {
    const doc = screen.ownerDocument;
    const bar = doc.createElement('div');
    bar.className = 'side-terminal-prompt-line';
    Object.assign(bar.style, { display: 'flex', alignItems: 'center', gap: '1.15ch', padding: '0 10px',
        minWidth: '0', flex: 'none', whiteSpace: 'nowrap', overflow: 'hidden', userSelect: 'none', lineHeight: '2.15' });
    screen.before(bar);
    const field = () => {
        const span = doc.createElement('span');
        Object.assign(span.style, { overflow: 'hidden', textOverflow: 'clip' });
        bar.append(span);
        return span;
    };
    const directory = field();
    const branch = field();
    const changes = field();
    const result = field();
    result.style.cssText += ';margin-left:auto;flex-shrink:0';
    // 颜色跟着终端当前配色走：底色、前景、分支用光标色、改动数用暗色
    const paint = () => {
        const theme = { ...FALLBACK, ...(term.options?.theme || {}) };
        bar.style.background = theme.background || '';
        bar.style.color = theme.foreground || '';
        directory.style.color = theme.foreground || '';
        branch.style.color = theme.cursor || theme.foreground || '';
        changes.style.color = theme.brightBlack;
        return theme;
    };
    let active = true, cwd = '', summary, timer, generation = 0, lastRun;
    function render() {
        const git = summary?.branch;
        directory.textContent = cwd.split(/[\\/]/).filter(Boolean).pop() || '❯';
        const name = git?.detached ? 'HEAD' : git?.head;
        branch.textContent = name ? `⎇ ${name}` : '';
        changes.textContent = [summary?.files && `±${summary.files}${summary.truncated ? '+' : ''}`,
            git?.ahead && `↑${git.ahead}`, git?.behind && `↓${git.behind}`].filter(Boolean).join(' ');
        const label = runLabel(lastRun, paint());
        result.textContent = label ? `AI ${label[0]}` : '';
        if (label) result.style.color = label[1];
    }
    function refreshGit() {
        clearTimeout(timer);
        const ticket = ++generation;
        // Only claim the branch for an exact registered root. A child may be a different repo.
        const ws = workspaces.find(w => w.path && normalize(w.path) === normalize(cwd));
        if (!ws || !api.gitChangeSummary) return;
        timer = setTimeout(async () => {
            try {
                const res = await api.gitChangeSummary(ws.id);
                if (!active || ticket !== generation) return;
                summary = res?.success ? res.data : null;
            } catch {
                if (!active || ticket !== generation) return;
                summary = null;
            }
            render();
        }, 350);
    }
    let atPrompt = false;
    function inspect() {
        if (!term.buffer?.active) return;
        const visibility = term.buffer.active.type === 'alternate' ? 'hidden' : 'visible';
        if (bar.style.visibility !== visibility) bar.style.visibility = visibility;
        const next = readPrompt(term);
        if (!next) { atPrompt = false; return; }
        if (atPrompt && next === cwd) return;
        atPrompt = true;
        if (next !== cwd) { cwd = next; summary = null; render(); }
        refreshGit();
    }
    const stopHighlights = mountSearchHighlights(term);
    const parsed = term.onWriteParsed?.(inspect);
    session.promptLineSince ??= Date.now();
    const off = getCommandRunsSource(api)?.subscribe(({ data }) => {
        if (!active) return;
        // 有多个终端时每个标签只看自己终端的命令；没记终端编号的记录算用户终端
        const own = session.terminalId || 'user';
        const latest = data?.find(run => (run?.terminalId || 'user') === own);
        lastRun = latest?.endedAt && latest.endedAt < session.promptLineSince ? null : latest;
        render();
        if (lastRun?.endedAt) refreshGit();
    });
    inspect();
    return {
        refresh() {
            bar.style.fontFamily = term.options.fontFamily;
            bar.style.fontSize = `${term.options.fontSize}px`;
            render();
        },
        reset() {
            clearTimeout(timer);
            generation++;
            session.promptLineSince = Date.now();
            cwd = '';
            summary = lastRun = null;
            atPrompt = false;
            render();
        },
        dispose() {
            if (!active) return;
            active = false;
            clearTimeout(timer);
            stopHighlights?.();
            parsed?.dispose();
            off?.();
            bar.remove();
        }
    };
}
