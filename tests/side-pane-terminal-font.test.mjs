import test from 'node:test';
import assert from 'node:assert/strict';

import { readTerminalFont, watchTerminalFont, clampTerminalFontSize } from '../modules/ui-system/side-pane/terminalFont.js';
import { CHAT_CODE_FONT_PRESETS } from '../modules/shared/chatFontPresets.js';

test('terminal font follows the code font setting and defaults to Consolas at 13px', () => {
    assert.deepEqual({ ...readTerminalFont(null) }, { fontFamily: CHAT_CODE_FONT_PRESETS.consolas, fontSize: 13 });
    assert.equal(readTerminalFont({ chatCodeFontPreset: 'jetbrains' }).fontFamily, CHAT_CODE_FONT_PRESETS.jetbrains);
    assert.equal(readTerminalFont({ chatCodeFontPreset: 'custom', chatCodeFontCustom: ' Iosevka ' }).fontFamily, 'Iosevka');
    assert.equal(readTerminalFont({ chatCodeFontPreset: 'custom', chatCodeFontCustom: '' }).fontFamily, CHAT_CODE_FONT_PRESETS.consolas);
});

test('terminal font size is clamped to 10-20 and falls back to 13', () => {
    assert.equal(clampTerminalFontSize(16), 16);
    assert.equal(clampTerminalFontSize('15'), 15);
    assert.equal(clampTerminalFontSize(4), 10);
    assert.equal(clampTerminalFontSize(40), 20);
    assert.equal(clampTerminalFontSize(undefined), 13);
    assert.equal(clampTerminalFontSize('abc'), 13);
    assert.equal(readTerminalFont({ terminalFontSize: 14.6 }).fontSize, 15);
});

test('watching reports the loaded settings once, then only real changes from settings updates', async () => {
    const win = new EventTarget();
    const seen = [];
    const api = { loadSettings: async () => ({ chatCodeFontPreset: 'fira', terminalFontSize: 15 }) };
    const stop = watchTerminalFont(win, api, font => seen.push({ ...font }));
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
    watchTerminalFont(win, api, font => seen.push(font.fontSize));
    win.dispatchEvent(Object.assign(new Event('global-settings-updated'), { detail: { settings: { terminalFontSize: 17 } } }));
    release({ terminalFontSize: 11 });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(seen, [17]);
});
