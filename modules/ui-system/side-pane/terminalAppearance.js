/**
 * modules/ui-system/side-pane/terminalAppearance.js
 * 侧栏终端的外观设置，保存后当场生效：
 * - 字体跟随“界面与外观 → 场景字体”里的代码字体（chatCodeFontPreset / chatCodeFontCustom）；
 * - 字号 terminalFontSize（10–20，默认 13）；
 * - 配色 terminalColorScheme：默认“跟随主题”（terminalTheme.js），另有几套常见终端配色，数值照各自官方定义；
 * - 提示行 terminalPromptLine：终端上方显示当前目录、Git 分支和改动数、AI 最近一条命令的结果，默认关。
 */

'use strict';

import { resolveChatCodeFontFamily } from '../../shared/chatFontPresets.js';

export const TERMINAL_FONT_SIZE_KEY = 'terminalFontSize';
export const TERMINAL_FONT_SIZE_DEFAULT = 13;
export const TERMINAL_FONT_SIZE_MIN = 10;
export const TERMINAL_FONT_SIZE_MAX = 20;

export const TERMINAL_SCHEME_KEY = 'terminalColorScheme';
export const TERMINAL_PROMPT_LINE_KEY = 'terminalPromptLine';

const preset = (label, colors) => Object.freeze({ label, colors: Object.freeze(colors) });

// 每套给齐 xterm 主题要的全部颜色：底色、前景、光标、选区和 16 色
export const TERMINAL_COLOR_PRESETS = Object.freeze({
    dracula: preset('Dracula', {
        background: '#282a36', foreground: '#f8f8f2', cursor: '#f8f8f2', cursorAccent: '#282a36',
        selectionBackground: 'rgba(68, 71, 90, 0.9)', selectionInactiveBackground: 'rgba(68, 71, 90, 0.5)',
        black: '#21222c', red: '#ff5555', green: '#50fa7b', yellow: '#f1fa8c',
        blue: '#bd93f9', magenta: '#ff79c6', cyan: '#8be9fd', white: '#f8f8f2',
        brightBlack: '#6272a4', brightRed: '#ff6e6e', brightGreen: '#69ff94', brightYellow: '#ffffa5',
        brightBlue: '#d6acff', brightMagenta: '#ff92df', brightCyan: '#a4ffff', brightWhite: '#ffffff',
    }),
    'one-dark': preset('One Dark', {
        background: '#282c34', foreground: '#abb2bf', cursor: '#528bff', cursorAccent: '#282c34',
        selectionBackground: 'rgba(62, 68, 81, 0.9)', selectionInactiveBackground: 'rgba(62, 68, 81, 0.5)',
        black: '#282c34', red: '#e06c75', green: '#98c379', yellow: '#e5c07b',
        blue: '#61afef', magenta: '#c678dd', cyan: '#56b6c2', white: '#abb2bf',
        brightBlack: '#5c6370', brightRed: '#e06c75', brightGreen: '#98c379', brightYellow: '#e5c07b',
        brightBlue: '#61afef', brightMagenta: '#c678dd', brightCyan: '#56b6c2', brightWhite: '#ffffff',
    }),
    'tokyo-night': preset('Tokyo Night', {
        background: '#1a1b26', foreground: '#c0caf5', cursor: '#c0caf5', cursorAccent: '#1a1b26',
        selectionBackground: 'rgba(51, 70, 124, 0.8)', selectionInactiveBackground: 'rgba(51, 70, 124, 0.4)',
        black: '#15161e', red: '#f7768e', green: '#9ece6a', yellow: '#e0af68',
        blue: '#7aa2f7', magenta: '#bb9af7', cyan: '#7dcfff', white: '#a9b1d6',
        brightBlack: '#414868', brightRed: '#f7768e', brightGreen: '#9ece6a', brightYellow: '#e0af68',
        brightBlue: '#7aa2f7', brightMagenta: '#bb9af7', brightCyan: '#7dcfff', brightWhite: '#c0caf5',
    }),
    'catppuccin-mocha': preset('Catppuccin Mocha', {
        background: '#1e1e2e', foreground: '#cdd6f4', cursor: '#f5e0dc', cursorAccent: '#1e1e2e',
        selectionBackground: 'rgba(88, 91, 112, 0.7)', selectionInactiveBackground: 'rgba(88, 91, 112, 0.4)',
        black: '#45475a', red: '#f38ba8', green: '#a6e3a1', yellow: '#f9e2af',
        blue: '#89b4fa', magenta: '#f5c2e7', cyan: '#94e2d5', white: '#bac2de',
        brightBlack: '#585b70', brightRed: '#f38ba8', brightGreen: '#a6e3a1', brightYellow: '#f9e2af',
        brightBlue: '#89b4fa', brightMagenta: '#f5c2e7', brightCyan: '#94e2d5', brightWhite: '#a6adc8',
    }),
    'gruvbox-dark': preset('Gruvbox 深色', {
        background: '#282828', foreground: '#ebdbb2', cursor: '#ebdbb2', cursorAccent: '#282828',
        selectionBackground: 'rgba(80, 73, 69, 0.9)', selectionInactiveBackground: 'rgba(80, 73, 69, 0.5)',
        black: '#282828', red: '#cc241d', green: '#98971a', yellow: '#d79921',
        blue: '#458588', magenta: '#b16286', cyan: '#689d6a', white: '#a89984',
        brightBlack: '#928374', brightRed: '#fb4934', brightGreen: '#b8bb26', brightYellow: '#fabd2f',
        brightBlue: '#83a598', brightMagenta: '#d3869b', brightCyan: '#8ec07c', brightWhite: '#ebdbb2',
    }),
    nord: preset('Nord', {
        background: '#2e3440', foreground: '#d8dee9', cursor: '#d8dee9', cursorAccent: '#2e3440',
        selectionBackground: 'rgba(67, 76, 94, 0.9)', selectionInactiveBackground: 'rgba(67, 76, 94, 0.5)',
        black: '#3b4252', red: '#bf616a', green: '#a3be8c', yellow: '#ebcb8b',
        blue: '#81a1c1', magenta: '#b48ead', cyan: '#88c0d0', white: '#e5e9f0',
        brightBlack: '#4c566a', brightRed: '#bf616a', brightGreen: '#a3be8c', brightYellow: '#ebcb8b',
        brightBlue: '#81a1c1', brightMagenta: '#b48ead', brightCyan: '#8fbcbb', brightWhite: '#eceff4',
    }),
});

export const TERMINAL_SCHEME_OPTIONS = Object.freeze([
    Object.freeze({ value: 'follow', label: '跟随主题' }),
    ...Object.entries(TERMINAL_COLOR_PRESETS).map(([value, { label }]) => Object.freeze({ value, label })),
]);

export function clampTerminalFontSize(value) {
    const size = Number(value);
    if (!Number.isFinite(size)) return TERMINAL_FONT_SIZE_DEFAULT;
    return Math.min(TERMINAL_FONT_SIZE_MAX, Math.max(TERMINAL_FONT_SIZE_MIN, Math.round(size)));
}

/** 全局设置 → 终端外观；认不出的配色回到“跟随主题” */
export function readTerminalAppearance(settings) {
    const source = settings && typeof settings === 'object' ? settings : {};
    const scheme = source[TERMINAL_SCHEME_KEY];
    return Object.freeze({
        fontFamily: resolveChatCodeFontFamily(source),
        fontSize: clampTerminalFontSize(source[TERMINAL_FONT_SIZE_KEY]),
        scheme: Object.hasOwn(TERMINAL_COLOR_PRESETS, scheme) ? scheme : 'follow',
        promptLine: source[TERMINAL_PROMPT_LINE_KEY] === true,
    });
}

const sameAppearance = (a, b) => a.fontFamily === b.fontFamily && a.fontSize === b.fontSize
    && a.scheme === b.scheme && a.promptLine === b.promptLine;

/**
 * 先读一次设置，之后设置变化时再读：整页保存、启动加载发 global-settings-updated，
 * 单项自动保存发 vcp-typed-settings-committed，两者的 detail.settings 都是保存后的全量设置；
 * 只在外观真的变了时回调。返回取消函数。
 */
export function watchTerminalAppearance(win, api, onChange) {
    let current = null;
    let disposed = false;
    const publish = (settings) => {
        if (disposed || !settings || typeof settings !== 'object') return;
        const next = readTerminalAppearance(settings);
        if (current && sameAppearance(current, next)) return;
        current = next;
        onChange(next);
    };
    const onEvent = event => publish(event?.detail?.settings);
    win?.addEventListener?.('global-settings-updated', onEvent);
    win?.addEventListener?.('vcp-typed-settings-committed', onEvent);
    Promise.resolve(api?.loadSettings?.()).then((result) => {
        // 事件先到了就不用这份可能更旧的
        if (!current) publish(result?.settings && typeof result.settings === 'object' ? result.settings : result);
    }).catch(() => {});
    return () => {
        disposed = true;
        win?.removeEventListener?.('global-settings-updated', onEvent);
        win?.removeEventListener?.('vcp-typed-settings-committed', onEvent);
    };
}
