export const CHAT_FONT_PRESETS = Object.freeze({
    system: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol"',
    segoe: '"Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif',
    ubuntu: '"Ubuntu", "Segoe UI", "Microsoft YaHei UI", sans-serif',
    yahei: '"Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", sans-serif',
    pingfang: '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", sans-serif',
    'source-han': '"Source Han Sans SC", "Noto Sans CJK SC", "Microsoft YaHei UI", sans-serif',
    serif: '"Noto Serif SC", "Source Han Serif SC", "Songti SC", Georgia, serif'
});

export const CHAT_CODE_FONT_PRESETS = Object.freeze({
    cascadia: '"Cascadia Code", "Consolas", "JetBrains Mono", monospace',
    fira: '"Fira Code", "Consolas", "JetBrains Mono", monospace',
    consolas: '"Consolas", "Monaco", "Courier New", monospace',
    system: 'ui-monospace, "SFMono-Regular", Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
    jetbrains: '"JetBrains Mono", "Cascadia Code", "Fira Code", "Consolas", monospace',
    monaspace: '"Monaspace Neon", "JetBrains Mono", "Cascadia Code", monospace'
});

export const TOOL_CARD_FONT_PRESETS = Object.freeze({
    ...CHAT_FONT_PRESETS,
    cascadia: CHAT_CODE_FONT_PRESETS.cascadia,
    fira: CHAT_CODE_FONT_PRESETS.fira,
    consolas: CHAT_CODE_FONT_PRESETS.consolas,
    jetbrains: CHAT_CODE_FONT_PRESETS.jetbrains,
    monaspace: CHAT_CODE_FONT_PRESETS.monaspace
});

export function sanitizeFontFamilyValue(value) {
    if (typeof value !== 'string') return '';
    return value.trim().replace(/[\r\n]+/g, ' ');
}

export function resolveFontFamilyFromPreset(presetMap, presetKey, customValue, fallbackKey) {
    const normalizedPreset = typeof presetKey === 'string' ? presetKey : fallbackKey;
    if (normalizedPreset === 'custom') {
        return sanitizeFontFamilyValue(customValue) || presetMap[fallbackKey];
    }
    return presetMap[normalizedPreset] || presetMap[fallbackKey];
}

export function resolveChatFontFamily(settings) {
    return resolveFontFamilyFromPreset(
        CHAT_FONT_PRESETS,
        settings?.chatFontPreset,
        settings?.chatFontCustom,
        'system'
    );
}

export function resolveChatCodeFontFamily(settings) {
    return resolveFontFamilyFromPreset(
        CHAT_CODE_FONT_PRESETS,
        settings?.chatCodeFontPreset,
        settings?.chatCodeFontCustom,
        'consolas'
    );
}

export function resolveDiaryFontFamily(settings) {
    return resolveFontFamilyFromPreset(
        CHAT_FONT_PRESETS,
        settings?.chatDiaryFontPreset,
        settings?.chatDiaryFontCustom,
        'serif'
    );
}

export function resolveToolFontFamily(settings) {
    return resolveFontFamilyFromPreset(
        TOOL_CARD_FONT_PRESETS,
        settings?.chatToolFontPreset,
        settings?.chatToolFontCustom,
        'system'
    );
}

export function applyChatFontVariables(rootStyle, settings = {}) {
    if (!rootStyle || typeof rootStyle.setProperty !== 'function') return null;
    const resolved = settings || {};
    const chatFontFamily = resolveChatFontFamily(resolved);
    const chatCodeFontFamily = resolveChatCodeFontFamily(resolved);
    const diaryFontFamily = resolveDiaryFontFamily(resolved);
    const toolFontFamily = resolveToolFontFamily(resolved);

    rootStyle.setProperty('--vcp-chat-font-family', chatFontFamily);
    rootStyle.setProperty('--vcp-chat-code-font-family', chatCodeFontFamily);
    rootStyle.setProperty('--vcp-diary-font-family', diaryFontFamily);
    rootStyle.setProperty('--vcp-tool-card-font-family', toolFontFamily);
    rootStyle.setProperty('--font-family', chatFontFamily);
    rootStyle.setProperty('--font-family-sans-serif', chatFontFamily);
    rootStyle.setProperty('--font-family-monospace', chatCodeFontFamily);
    return { chatFontFamily, chatCodeFontFamily, diaryFontFamily, toolFontFamily };
}
