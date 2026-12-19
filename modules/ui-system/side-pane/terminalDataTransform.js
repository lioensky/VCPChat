/**
 * modules/ui-system/side-pane/terminalDataTransform.js
 * PSReadLine 行编辑重绘的背景修正：Windows PowerShell / PSReadLine 重绘当前输入行时，用 ANSI 40m（黑底）
 * 给行尾空白补背景；侧栏终端的背景不是 ANSI black，xterm 会把这些空白画成一条灰块，这里把 40 换回默认背景 49。
 *
 * 移植自 ZCode `packages/ui/src/terminal/terminalDataTransform.ts`（zai-org/ZCode，Apache-2.0），
 * 由 TypeScript 改写为原生 JS；逻辑不变，只是是否为 PowerShell 由调用方告知。
 */

'use strict';

const ESC = String.fromCharCode(0x1b);
const SGR_SEQUENCE_PATTERN = new RegExp(`${ESC}\\[([0-9;]*)m`, 'g');
const PSREADLINE_REDRAW_CURSOR_PATTERN = new RegExp(`${ESC}\\[\\d+;\\d+H`);

function replaceAnsiBlackBackgroundWithDefault(data) {
    // 256 色索引或 RGB 分量也可能是 37、40，不是前景或背景指令。
    let sawDefaultForeground = false;
    let matchedRedraw = false;
    const result = data.replace(SGR_SEQUENCE_PATTERN, (sequence, rawParams) => {
        const params = rawParams.length > 0 ? rawParams.split(';') : ['0'];
        let changed = false;
        let hasForeground = false;
        for (let i = 0; i < params.length; i++) {
            const code = params[i];
            if (code === '38' || code === '48' || code === '58') {
                if (params[i + 1] === '5') i += 2;
                else if (params[i + 1] === '2') i += 4;
            } else if (code === '37') {
                hasForeground = true;
            } else if (code === '40') {
                if (sawDefaultForeground) matchedRedraw = true;
                params[i] = '49';
                changed = true;
            }
        }
        if (hasForeground) sawDefaultForeground = true;
        return changed ? `${ESC}[${params.join(';')}m` : sequence;
    });
    return matchedRedraw ? result : data;
}

/**
 * @param {string} data PTY 输出的一块
 * @param {boolean} powershell 当前终端是否使用 PowerShell
 */
export function normalizePowerShellReadlineRedraw(data, powershell) {
    if (!powershell || typeof data !== 'string') return data;
    // 只认带光标定位、不换行、37…40m 的单行重绘，命令自己输出的黑底不动
    if (!data.includes(ESC) || data.includes('\n')) return data;
    if (!PSREADLINE_REDRAW_CURSOR_PATTERN.test(data)) return data;
    if (!data.includes('37') || !data.includes('40')) return data;
    return replaceAnsiBlackBackgroundWithDefault(data);
}
