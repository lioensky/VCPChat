'use strict';

// 向文坊内嵌 VCP 气泡阅读提供主聊天全局外观设置（只读白名单字段，不暴露隐私键值）。
const path = require('path');
const fs = require('fs-extra');

const VIEWER_APPEARANCE_KEYS = [
    'chatFontPreset',
    'chatFontCustom',
    'chatCodeFontPreset',
    'chatCodeFontCustom',
    'messageBgColor',
    'messageBgOpacity',
    'assistantBubbleStyle',
    'chatBackgroundColor',
    'accentColor',
    'theme',
    'uiColorTheme',
    'uiMode',
    'chatCodeTheme',
    'chatCodeFontSize',
    'fontScale',
    'appearanceProfile',
];

async function readViewerAppearanceSettings(appDataRoot) {
    if (!appDataRoot) return null;
    const settingsPath = path.join(appDataRoot, 'settings.json');
    try {
        if (!await fs.pathExists(settingsPath)) return null;
        const stored = await fs.readJson(settingsPath);
        if (!stored || typeof stored !== 'object') return null;
        const picked = {};
        for (const key of VIEWER_APPEARANCE_KEYS) {
            if (stored[key] !== undefined) picked[key] = stored[key];
        }
        return picked;
    } catch {
        return null;
    }
}

function register(ipcMain, deps = {}) {
    ipcMain.removeHandler('scriptorium:viewer-appearance');
    ipcMain.handle('scriptorium:viewer-appearance', async () => ({
        success: true,
        settings: await readViewerAppearanceSettings(deps.appDataRoot?.() || null),
    }));
}

module.exports = {
    VIEWER_APPEARANCE_KEYS,
    readViewerAppearanceSettings,
    register,
};
