// modules/ipc/emoticonHandlers.js

const { ipcMain } = require('electron');
const fs = require('fs-extra');
const path = require('path');
const { normalizeVcpServerUrl } = require('../utils/vcpServerRoutes');

let emoticonLibrary = [];
let settingsFilePath;
let emoticonLibraryPath;
let degradedReason = null;
let hasWarnedForCurrentReason = false;
let accessKey = null;

function readAccess(settings) {
    return {
        baseUrl: normalizeVcpServerUrl(settings?.vcpServerUrl),
        fileKey: typeof settings?.fileKey === 'string' ? settings.fileKey.trim() : '',
    };
}

function buildEmoticonUrl({ baseUrl, fileKey }, category, filename) {
    return `${baseUrl}/pw=${fileKey}/images/${encodeURIComponent(category)}/${encodeURIComponent(filename)}`;
}

function setDegradedState(reason) {
    emoticonLibrary = [];
    if (degradedReason === reason && hasWarnedForCurrentReason) {
        return;
    }

    degradedReason = reason;
    hasWarnedForCurrentReason = true;
    console.warn(`[EmoticonFixer] Emoji library degraded: ${reason}`);
}

function clearDegradedState() {
    degradedReason = null;
    hasWarnedForCurrentReason = false;
}

async function initialize(paths) {
    settingsFilePath = paths.SETTINGS_FILE;
    emoticonLibraryPath = path.join(paths.APP_DATA_ROOT_IN_PROJECT, 'emoticon_library.json');

    const { settingsManager, mainWindow } = paths;
    // 服务器地址或图床密码改变后重新生成清单，并通知界面重新读取
    const onSettings = async settings => {
        const nextKey = JSON.stringify(readAccess(settings));
        if (nextKey === accessKey) return;
        const known = accessKey !== null;
        accessKey = nextKey;
        if (!known) return;
        clearDegradedState();
        await generateEmoticonLibrary();
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('emoticon-library-updated');
    };
    settingsManager?.on?.('settings-updated', onSettings);
    settingsManager?.on?.('settings-external-updated', payload => onSettings(payload?.settings));
    accessKey = JSON.stringify(readAccess(await fs.readJson(settingsFilePath).catch(() => null)));
}

/** 清单可能来自旧缓存，交出前按当前的服务器地址和图床密码重写地址。 */
async function withCurrentAccess(library) {
    const access = readAccess(await fs.readJson(settingsFilePath).catch(() => null));
    if (!access.baseUrl || !access.fileKey) return library;
    return library.map(item => (item?.category && item?.filename
        ? { ...item, url: buildEmoticonUrl(access, item.category, item.filename) }
        : item));
}

async function generateEmoticonLibrary() {
    console.log('[EmoticonFixer] Starting to generate emoticon library...');

    try {
        const settings = await fs.readJson(settingsFilePath);
        const vcpServerUrl = settings.vcpServerUrl;
        if (!vcpServerUrl) {
            setDegradedState('missing vcpServerUrl in settings.json');
            return [];
        }

        const { baseUrl, fileKey } = readAccess(settings);
        if (!fileKey) {
            setDegradedState('missing fileKey in settings.json');
            return [];
        }

        if (!baseUrl) {
            setDegradedState('invalid VCP server address');
            return [];
        }

        const forumConfigPath = path.join(path.dirname(settingsFilePath), 'UserData', 'forum.config.json');
        let authHeader = null;
        if (await fs.pathExists(forumConfigPath)) {
            try {
                const forumConfig = await fs.readJson(forumConfigPath);
                if (forumConfig?.username && forumConfig?.password) {
                    authHeader = `Basic ${Buffer.from(`${forumConfig.username}:${forumConfig.password}`).toString('base64')}`;
                }
            } catch (forumConfigError) {
                console.warn(`[EmoticonFixer] Failed to read forum config for emoji API auth: ${forumConfigError.message}`);
            }
        }

        const response = await fetch(`${baseUrl}/admin_api/emojis/list`, {
            method: 'GET',
            headers: authHeader ? { Authorization: authHeader } : {}
        });

        if (!response.ok) {
            const authHint = response.status === 401 || response.status === 403
                ? ' (admin auth required, please login in Forum page)'
                : '';
            setDegradedState(`failed to fetch emoji list: HTTP ${response.status}${authHint}`);
            return [];
        }

        const payload = await response.json();
        if (!payload?.success || !payload?.data || typeof payload.data !== 'object') {
            setDegradedState('invalid emoji list response payload');
            return [];
        }

        const library = [];
        for (const [category, filenames] of Object.entries(payload.data)) {
            if (!Array.isArray(filenames)) continue;

            for (const rawFilename of filenames) {
                const filename = typeof rawFilename === 'string' ? rawFilename.trim() : '';
                if (!filename) continue;

                library.push({
                    url: buildEmoticonUrl({ baseUrl, fileKey }, category, filename),
                    category,
                    filename,
                    searchKey: `${String(category).toLowerCase()}/${filename.toLowerCase()}`
                });
            }
        }

        await fs.writeJson(emoticonLibraryPath, library, { spaces: 2 });
        emoticonLibrary = library;
        clearDegradedState();
        console.log(`[EmoticonFixer] Successfully generated emoticon library with ${library.length} items.`);
        return library;
    } catch (error) {
        setDegradedState(error.message || 'unexpected generator error');
        return [];
    }
}

function setupEmoticonHandlers() {
    generateEmoticonLibrary();

    ipcMain.handle('get-emoticon-library', async () => {
        if (emoticonLibrary.length > 0) {
            return withCurrentAccess(emoticonLibrary);
        }

        if (await fs.pathExists(emoticonLibraryPath)) {
            try {
                emoticonLibrary = await fs.readJson(emoticonLibraryPath);
                if (Array.isArray(emoticonLibrary) && emoticonLibrary.length > 0) {
                    return withCurrentAccess(emoticonLibrary);
                }
            } catch (error) {
                console.warn(`[EmoticonFixer] Failed to read cache ${emoticonLibraryPath}: ${error.message}`);
            }
        }

        clearDegradedState();
        const generatedLibrary = await generateEmoticonLibrary();
        return Array.isArray(generatedLibrary) ? generatedLibrary : [];
    });

    ipcMain.on('regenerate-emoticon-library', async () => {
        clearDegradedState();
        await generateEmoticonLibrary();
    });
}

module.exports = {
    initialize,
    setupEmoticonHandlers,
    getEmoticonLibrary: () => degradedReason ? [] : emoticonLibrary
};
