import test from 'node:test';
import assert from 'node:assert/strict';

import { readTerminalAppearance, watchTerminalAppearance, clampTerminalFontSize, TERMINAL_COLOR_PRESETS, TERMINAL_SCHEME_OPTIONS } from '../modules/ui-system/side-pane/terminalAppearance.js';
import { buildTerminalTheme } from '../modules/ui-system/side-pane/terminalTheme.js';
import { CHAT_CODE_FONT_PRESETS } from '../modules/shared/chatFontPresets.js';

test('terminal font follows the code font setting and defaults to Consolas at 13px', () => {
    assert.deepEqual({ ...readTerminalAppearance(null) }, { fontFamily: CHAT_CODE_FONT_PRESETS.consolas, fontSize: 13, scheme: 'follow', promptLine: false });
    assert.equal(readTerminalAppearance({ chatCodeFontPreset: 'jetbrains' }).fontFamily, CHAT_CODE_FONT_PRESETS.jetbrains);
    assert.equal(readTerminalAppearance({ chatCodeFontPreset: 'custom', chatCodeFontCustom: ' Iosevka ' }).fontFamily, 'Iosevka');
    assert.equal(readTerminalAppearance({ chatCodeFontPreset: 'custom', chatCodeFontCustom: '' }).fontFamily, CHAT_CODE_FONT_PRESETS.consolas);
});

test('terminal font size is clamped to 10-20 and falls back to 13', () => {
    assert.equal(clampTerminalFontSize(16), 16);
    assert.equal(clampTerminalFontSize('15'), 15);
    assert.equal(clampTerminalFontSize(4), 10);
    assert.equal(clampTerminalFontSize(40), 20);
    assert.equal(clampTerminalFontSize(undefined), 13);
    assert.equal(clampTerminalFontSize('abc'), 13);
    assert.equal(readTerminalAppearance({ terminalFontSize: 14.6 }).fontSize, 15);
});

test('watching reports the loaded settings once, then only real changes from settings updates', async () => {
    const win = new EventTarget();
    const seen = [];
    const api = { loadSettings: async () => ({ chatCodeFontPreset: 'fira', terminalFontSize: 15 }) };
    const stop = watchTerminalAppearance(win, api, ({ fontFamily, fontSize }) => seen.push({ fontFamily, fontSize }));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(seen, [{ fontFamily: CHAT_CODE_FONT_PRESETS.fira, fontSize: 15 }]);

    const update = settings => win.dispatchEvent(Object.assign(new Event('global-settings-updated'), { detail: { settings } }));
    update({ chatCodeFontPreset: 'fira', terminalFontSize: 15, unrelated: 1 });
    assert.equal(seen.length, 1, 'an unrelated settings change does not touch the terminal');
    update({ chatCodeFontPreset: 'fira', terminalFontSize: 18 });
    assert.deepEqual(seen.at(-1), { fontFamily: CHAT_CODE_FONT_PRESETS.fira, fontSize: 18 });

    // 单项自动保存（设置页改一个下拉框）走另一个事件
    win.dispatchEvent(Object.assign(new Event('vcp-typed-settings-committed'), { detail: { settings: { chatCodeFontPreset: 'jetbrains', terminalFontSize: 18 } } }));
    assert.deepEqual(seen.at(-1), { fontFamily: CHAT_CODE_FONT_PRESETS.jetbrains, fontSize: 18 });

    stop();
    update({ chatCodeFontPreset: 'cascadia', terminalFontSize: 12 });
    assert.equal(seen.length, 3, 'nothing is reported after stopping');
});

test('a settings update that arrives before the initial load wins over the older loaded copy', async () => {
    const win = new EventTarget();
    const seen = [];
    let release;
    const api = { loadSettings: () => new Promise(resolve => { release = resolve; }) };
    watchTerminalAppearance(win, api, font => seen.push(font.fontSize));
    win.dispatchEvent(Object.assign(new Event('global-settings-updated'), { detail: { settings: { terminalFontSize: 17 } } }));
    release({ terminalFontSize: 11 });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(seen, [17]);
});

test('colour scheme: follow by default, published presets by name, unknown values fall back to follow', () => {
    assert.equal(readTerminalAppearance({ terminalColorScheme: 'dracula' }).scheme, 'dracula');
    assert.equal(readTerminalAppearance({ terminalColorScheme: 'graphite' }).scheme, 'follow');
    assert.equal(readTerminalAppearance({ terminalColorScheme: 'toString' }).scheme, 'follow');
    assert.deepEqual(TERMINAL_SCHEME_OPTIONS.map(o => o.value), ['follow', 'dracula', 'one-dark', 'tokyo-night', 'catppuccin-mocha', 'gruvbox-dark', 'nord']);
    const keys = ['background', 'foreground', 'cursor', 'cursorAccent', 'selectionBackground', 'selectionInactiveBackground',
        'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
        'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'];
    for (const [name, { colors }] of Object.entries(TERMINAL_COLOR_PRESETS)) {
        assert.deepEqual(Object.keys(colors).sort(), [...keys].sort(), `${name} gives every xterm colour`);
        assert.deepEqual(buildTerminalTheme(null, null, name), { ...colors }, `${name} does not read the page`);
    }
    assert.equal(readTerminalAppearance({ terminalPromptLine: true }).promptLine, true);
    assert.equal(readTerminalAppearance({ terminalPromptLine: 'yes' }).promptLine, false);
});

test('changing only the scheme or the prompt line is reported as a change', async () => {
    const win = new EventTarget();
    const seen = [];
    watchTerminalAppearance(win, { loadSettings: async () => ({}) }, next => seen.push(`${next.scheme}/${next.promptLine}`));
    await new Promise(resolve => setTimeout(resolve, 0));
    const commit = settings => win.dispatchEvent(Object.assign(new Event('vcp-typed-settings-committed'), { detail: { settings } }));
    commit({ terminalColorScheme: 'nord' });
    commit({ terminalColorScheme: 'nord', terminalPromptLine: true });
    commit({ terminalColorScheme: 'nord', terminalPromptLine: true });
    assert.deepEqual(seen, ['follow/false', 'nord/false', 'nord/true']);
});
