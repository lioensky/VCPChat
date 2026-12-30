// modules/ipc/themeHandlers.js

const { ipcMain, BrowserWindow, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs-extra');
const crypto = require('crypto');
const { extractThemePreviewVariables } = require('../services/themePreviewVariables');
const { PRELOAD_ROLES, resolveProjectPreload } = require('../services/preloadPaths');
// sharp is now lazy-loaded

let themesWindow = null;
let mainWindow = null; // To be initialized
let openChildWindows = []; // To be initialized
let WALLPAPER_THUMBNAIL_CACHE_DIR;
let PROJECT_ROOT;
let settingsManager;
let boundSettingsManager = null;
let isInitialized = false;
let currentFontScale = 'normal';
let fontScaleRevision = 0;

function resolveFontScale(settings) {
    const candidate = settings?.appearanceProfile?.fontScale ?? settings?.fontScale;
    return candidate === 'small' || candidate === 'large' ? candidate : 'normal';
}

function syncFontScale(settings, { broadcast = true } = {}) {
    const nextScale = resolveFontScale(settings);
    fontScaleRevision += 1;
    if (nextScale === currentFontScale) return;
    currentFontScale = nextScale;
    if (broadcast) {
        broadcastThemeUpdate(nextScale, 'appearance-font-scale-updated');
    }
}

async function getCurrentFontScale() {
    if (typeof settingsManager?.readSettings !== 'function') return currentFontScale;
    const revisionAtStart = fontScaleRevision;
    try {
        const scale = resolveFontScale(await settingsManager.readSettings());
        if (fontScaleRevision === revisionAtStart) {
            fontScaleRevision += 1;
            currentFontScale = scale;
        }
        return currentFontScale;
    } catch {
        return currentFontScale;
    }
}

function getCachedFontScale() {
    return currentFontScale;
}

const handleSettingsUpdated = settings => {
    syncFontScale(settings);
};

const handleSettingsExternalUpdated = payload => {
    if (payload?.settings && typeof payload.settings === 'object') {
        syncFontScale(payload.settings);
        return;
    }
    void getCurrentFontScale();
};

function bindSettingsManager(nextManager) {
    if (boundSettingsManager === nextManager) return;
    if (typeof boundSettingsManager?.off === 'function') {
        boundSettingsManager.off('settings-updated', handleSettingsUpdated);
        boundSettingsManager.off('settings-external-updated', handleSettingsExternalUpdated);
    } else if (typeof boundSettingsManager?.removeListener === 'function') {
        boundSettingsManager.removeListener('settings-updated', handleSettingsUpdated);
        boundSettingsManager.removeListener('settings-external-updated', handleSettingsExternalUpdated);
    }
    boundSettingsManager = nextManager || null;
    if (typeof boundSettingsManager?.on === 'function') {
        boundSettingsManager.on('settings-updated', handleSettingsUpdated);
        boundSettingsManager.on('settings-external-updated', handleSettingsExternalUpdated);
    }
    void getCurrentFontScale();
}

const handleOpenThemesWindow = () => {
    createThemesWindow();
};

const handleSetThemeMode = async (event, themeMode) => {
    if (['light', 'dark', 'system'].includes(themeMode)) {
        console.log(`[ThemeHandlers] Setting theme source to: ${themeMode}`);
        nativeTheme.themeSource = themeMode;
        if (settingsManager) {
            try {
                await settingsManager.updateSettings(settings => ({
                    ...settings,
                    currentThemeMode: themeMode,
                    themeLastUpdated: Date.now()
                }));
                console.log(`[ThemeHandlers] Saved theme mode '${themeMode}' to settings.`);
            } catch (error) {
                console.error('[ThemeHandlers] Failed to save theme mode setting:', error);
            }
        }
    }
};

const handleNativeThemeUpdated = () => {
    const theme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
    broadcastThemeUpdate(theme);
};

const handleGetCurrentTheme = () => {
    return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
};

const handleGetThemes = async () => {
    const themesDir = path.join(PROJECT_ROOT, 'styles', 'themes');
    const activeThemePath = path.join(PROJECT_ROOT, 'styles', 'themes.css');
    const activeThemeContent = await fs.pathExists(activeThemePath)
        ? await fs.readFile(activeThemePath, 'utf-8')
        : null;
    const files = await fs.readdir(themesDir);
    const themePromises = files
        .filter(file => file.startsWith('themes') && file.endsWith('.css'))
        .map(async (file) => {
            const filePath = path.join(themesDir, file);
            const content = await fs.readFile(filePath, 'utf-8');
            
            const nameMatch = content.match(/\* Theme Name: (.*)/);
            const name = nameMatch ? nameMatch[1].trim() : path.basename(file, '.css').replace('themes', '');

            const { dark: darkVariables, light: lightVariables } = extractThemePreviewVariables(content);

            return {
                fileName: file,
                filePath,
                name: name,
                isActive: activeThemeContent !== null && content === activeThemeContent,
                variables: {
                    dark: darkVariables,
                    light: lightVariables
                }
            };
        });
    return Promise.all(themePromises);
};

const handleApplyTheme = async (event, themeFileName) => {
    try {
        const sourcePath = path.join(PROJECT_ROOT, 'styles', 'themes', themeFileName);
        const targetPath = path.join(PROJECT_ROOT, 'styles', 'themes.css');
        const themeContent = await fs.readFile(sourcePath, 'utf-8');
        await fs.writeFile(targetPath, themeContent, 'utf-8');
        broadcastThemeUpdate(Date.now(), 'theme-stylesheet-updated');
        
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.reload();
        }
        if (themesWindow && !themesWindow.isDestroyed()) {
            themesWindow.reload();
        }
    } catch (error) {
        console.error('Failed to apply theme:', error);
    }
};

const handleGetWallpaperThumbnail = async (event, rawPath) => {
    const THUMBNAIL_WIDTH = 400;

    if (!rawPath || typeof rawPath !== 'string' || rawPath === 'none') {
        throw new Error('Invalid path provided for thumbnail generation.');
    }

    const match = rawPath.match(/url\(['"]?(.*?)['"]?\)/);
    const cleanedPath = match ? match[1] : rawPath;

    const absolutePath = path.resolve(PROJECT_ROOT, 'Themesmodules', cleanedPath);

    const hash = crypto.createHash('md5').update(absolutePath).digest('hex');
    const thumbnailFilename = `${hash}.jpeg`;
    const cachedThumbnailPath = path.join(WALLPAPER_THUMBNAIL_CACHE_DIR, thumbnailFilename);

    try {
        if (await fs.pathExists(cachedThumbnailPath)) {
            return cachedThumbnailPath;
        }
    } catch (e) {
        console.error(`Error checking for existing thumbnail: ${cachedThumbnailPath}`, e);
    }

    try {
        if (!(await fs.pathExists(absolutePath))) {
            return null;
        }
    } catch (e) {
        console.error(`Error checking wallpaper source file: ${absolutePath}`, e);
        throw e;
    }

    try {
        const sharp = require('sharp'); // Lazy load
        await sharp(absolutePath)
            .resize(THUMBNAIL_WIDTH)
            .jpeg({ quality: 80 })
            .toFile(cachedThumbnailPath);

        console.log(`Generated thumbnail for ${absolutePath} at ${cachedThumbnailPath}`);
        return cachedThumbnailPath;
    } catch (error) {
        console.error(`Sharp failed to generate thumbnail for ${absolutePath}:`, error);
        throw error;
    }
};

function createThemesWindow() {
    if (themesWindow && !themesWindow.isDestroyed()) {
        themesWindow.focus();
        return;
    }
    themesWindow = new BrowserWindow({
        width: 850,
        height: 700,
        title: '主题选择',
        modal: false,
        frame: false, // 移除原生窗口框架
        webPreferences: {
            preload: resolveProjectPreload(PROJECT_ROOT, PRELOAD_ROLES.UTILITY),
            sandbox: false, // preloads/* 需要 require 本地模块，见 preloads/README.md
            contextIsolation: true,
        },
        icon: path.join(PROJECT_ROOT, 'assets', 'icon.png'),
        show: false,
    });

    themesWindow.loadFile(path.join(PROJECT_ROOT, 'Themesmodules/themes.html'));
    themesWindow.setMenu(null);
    openChildWindows.push(themesWindow);
    
    themesWindow.once('ready-to-show', () => {
        themesWindow.show();
    });

    themesWindow.on('closed', () => {
        const index = openChildWindows.indexOf(themesWindow);
        if (index !== -1) openChildWindows.splice(index, 1);
        themesWindow = null;
    });
}

function initialize(options) {
    mainWindow = options.mainWindow;
    openChildWindows = options.openChildWindows;
    PROJECT_ROOT = options.projectRoot;
    settingsManager = options.settingsManager;
    WALLPAPER_THUMBNAIL_CACHE_DIR = path.join(options.APP_DATA_ROOT_IN_PROJECT, 'WallpaperThumbnailCache');

    bindSettingsManager(settingsManager);

    if (isInitialized) {
        return;
    }

    ipcMain.on('open-themes-window', handleOpenThemesWindow);
    ipcMain.on('set-theme-mode', handleSetThemeMode);

    // Listen for theme changes and notify all relevant windows
    nativeTheme.on('updated', handleNativeThemeUpdated);

    // Allow renderer processes to get the current theme
    ipcMain.handle('get-current-theme', handleGetCurrentTheme);
    ipcMain.handle('get-themes', handleGetThemes);
    ipcMain.on('apply-theme', handleApplyTheme);
    ipcMain.handle('get-wallpaper-thumbnail', handleGetWallpaperThumbnail);

    isInitialized = true;
}

// Function to broadcast theme updates to all windows
function broadcastThemeUpdate(theme, channel = 'theme-updated') {
    if (channel === 'theme-updated') {
        console.log(`[ThemeHandlers] Theme updated to: ${theme}. Notifying windows.`);
    }
    const targets = new Set();
    const addContents = contents => {
        if (contents && !contents.isDestroyed?.() && !contents.isCrashed?.()) targets.add(contents);
    };
    const addWindow = win => {
        if (win && !win.isDestroyed?.()) addContents(win.webContents);
    };

    addWindow(mainWindow);
    openChildWindows.forEach(addWindow);

    // Embedded applications are WebContentsViews owned by the main window,
    // not BrowserWindows, so they are absent from openChildWindows.
    // Forward the same authoritative theme event to every live child view.
    mainWindow?.contentView?.children?.forEach(view => addContents(view?.webContents));

    targets.forEach(contents => {
        try {
            contents.send(channel, theme);
        } catch (error) {
            console.warn('[ThemeHandlers] Failed to notify a theme target:', error.message);
        }
    });
}

module.exports = {
    initialize,
    broadcastThemeUpdate,
    resolveFontScale,
    getCurrentFontScale,
    getCachedFontScale
};
