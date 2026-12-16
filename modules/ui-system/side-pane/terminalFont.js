/**
 * modules/ui-system/side-pane/terminalFont.js
 * 侧栏终端的字体与字号：字体跟随“界面与外观 → 场景字体”里的代码字体（chatCodeFontPreset / chatCodeFontCustom），
 * 字号取 terminalFontSize（10–20，默认 13）。设置保存后当场生效。
 */

'use strict';

import { resolveChatCodeFontFamily } from '../../shared/chatFontPresets.js';

export const TERMINAL_FONT_SIZE_KEY = 'terminalFontSize';
export const TERMINAL_FONT_SIZE_DEFAULT = 13;
export const TERMINAL_FONT_SIZE_MIN = 10;
export const TERMINAL_FONT_SIZE_MAX = 20;

export function clampTerminalFontSize(value) {
    const size = Number(value);
    if (!Number.isFinite(size)) return TERMINAL_FONT_SIZE_DEFAULT;
    return Math.min(TERMINAL_FONT_SIZE_MAX, Math.max(TERMINAL_FONT_SIZE_MIN, Math.round(size)));
}

/** 全局设置 → xterm 的 fontFamily / fontSize */
export function readTerminalFont(settings) {
    const source = settings && typeof settings === 'object' ? settings : {};
    return Object.freeze({
        fontFamily: resolveChatCodeFontFamily(source),
        fontSize: clampTerminalFontSize(source[TERMINAL_FONT_SIZE_KEY]),
    });
}

/**
 * 先读一次设置，之后设置变化时再读：整页保存、启动加载发 global-settings-updated，
 * 单项自动保存发 vcp-typed-settings-committed，两者的 detail.settings 都是保存后的全量设置；
 * 只在字体或字号真的变了时回调。返回取消函数。
 */
export function watchTerminalFont(win, api, onChange) {
    let current = null;
    let disposed = false;
    const publish = (settings) => {
        if (disposed || !settings || typeof settings !== 'object') return;
        const next = readTerminalFont(settings);
        if (current && current.fontFamily === next.fontFamily && current.fontSize === next.fontSize) return;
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
